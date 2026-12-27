importScripts('https://cdn.jsdelivr.net/npm/bitcoinjs-lib-browser@5.1.7/bitcoinjs.min.js');

const baseName = "appBase",
    objectStores = 
    {
        mainCount : "mainCount",
        settings : "settings",
        main : "main"
    };

var myKeyPair = {publicKey: null, privateKey: null},
    mySessionHash = null,  // challenge-response: хеш сессии для проверки подписи Recipient
    wsScheme = (self.location.protocol === "https:" ? "wss://" : "ws://"),
    defaultWsUri = {url: wsScheme + self.location.host, channelId: null}, 
    limit = 0, maxAge = 0, minDate = 0, dateNow = 0, websockets = [];

// WebRTC: таймаут ожидания установки data channel (мс)
var WEBRTC_TIMEOUT = 5000;

constructor();

// Периодическое "подёргивание" соединения: раз в NUDGE_INTERVAL мс переподтверждаем
// регистрацию своего канала на сервере. По живому соединению просто уходит channelId
// (сервер безвредно пересылает его участникам канала), а если соединение оборвалось —
// sendTo сам его восстанавливает. Никаких автопереподключений по событию close.
var NUDGE_INTERVAL = 60000;
setInterval(function(){
    if(defaultWsUri.channelId){
        sendTo(defaultWsUri.url, defaultWsUri.channelId);
    }
}, NUDGE_INTERVAL);

//db:
function connectDB(f){
    var request = indexedDB.open(baseName, 1);
    request.onerror = logerr;
    request.onsuccess = function(){
        f(request.result);
    }
    request.onupgradeneeded = function(e){
        const db = e.target.result,
            settings = db.createObjectStore(objectStores.settings, { keyPath: "param" }),
            main = db.createObjectStore(objectStores.main, { keyPath: "pubKey" }),
            mainCount = db.createObjectStore(objectStores.mainCount, { keyPath: "date" });

        main.createIndex("idx_date", "date", { unique: false });

        connectDB(f);
    }
}

function getSettings(f){
    let result = {};
    connectDB(function(db){
        const tx = db.transaction([objectStores.settings], "readonly");
        tx.onerror = logerr;
        let request = tx.objectStore(objectStores.settings).openCursor();
        request.onerror = logerr;
        request.onsuccess = (event) => {
            const cursor = event.target.result;
            if(cursor){
                result[cursor.value.param] = cursor.value.value;
                cursor.continue();
            }else{
                f(result);
            }
        };
    });
}

function setSettings(param, value){
    connectDB(function(db){
        const tx = db.transaction([objectStores.settings], "readwrite");
        tx.onerror = logerr;
        let request = tx.objectStore(objectStores.settings).put({ param: param, value: value });
        request.onerror = logerr;
        request.onsuccess = (event) => {
            if(param === "privateKey"){
                postMessage("SETTINGS", { param: param, value: genQRString(value)});
            }else{
                postMessage("SETTINGS", { param: param, value: value });
            }
        };
    });
}

function getRandomIntInclusive(date, f) {
    connectDB(function(db){
        const tx = db.transaction([objectStores.mainCount], "readonly");
        tx.onerror = logerr;
        let request = tx.objectStore(objectStores.mainCount).get(date);
        request.onerror = logerr;
        request.onsuccess = (event) => {
            const cursor = event.target.result;
            if (cursor) {
                max = Math.floor(cursor.count);
                f(Math.floor(Math.random() * max));
            }else{
                f(0);
            }
        };
    });  
}

function getStat(f) {
    connectDB(function(db){
        const results = {date:[], count:[]};
        const tx = db.transaction([objectStores.mainCount], "readonly");
        tx.onerror = logerr;
        let request = tx.objectStore(objectStores.mainCount).openCursor();
        request.onerror = logerr;
        request.onsuccess = (event) => {
            const cursor = event.target.result;
            if (cursor) {
                let dateStr = cursor.value.date.toString();
                dateStr = dateStr.slice(0, 4) + "-" + dateStr.slice(4);
                dateStr = dateStr.slice(0, 7) + "-" + dateStr.slice(7);
                results.date.push(dateStr);
                results.count.push(cursor.value.count);
                cursor.continue();
            } else {
                f(results); // No more records
            }
        };
    });
}

function findPubKey(pubKey, f){
    connectDB(function(db){
        let request = db.transaction([objectStores.main], "readonly").objectStore(objectStores.main).openCursor(pubKey);
        request.onerror = logerr;
        request.onsuccess = (event) => {
            const cursor = event.target.result;
            if (cursor) {
                f(true);
            } else {
                f(false);
            }
        };
    });
}

function getPubKeys(date, offset, limit, f){
    let skipCount = 0, retrievedCount = 0;
    const results = [];
    connectDB(function(db){
        const tx = db.transaction([objectStores.main], "readonly");
        tx.onerror = logerr;
        let request = tx.objectStore(objectStores.main).index("idx_date").openCursor(date);
        request.onerror = logerr;
        request.onsuccess = (event) => {
            const cursor = event.target.result;
            if (cursor) {
                if (skipCount < offset) {
                    skipCount++;
                    cursor.continue();
                } else if (retrievedCount < limit) {
                    results.push(cursor.value);
                    retrievedCount++;
                    cursor.continue();
                } else {
                    f(results); // Limit reached
                }
            } else {
                f(results); // No more records
            }
        };
    });
}

function insertPubKeys(pubKeys, date){
    connectDB(function(db){
        let count = 0;
        const tx = db.transaction([objectStores.main], "readwrite");
        tx.onerror = logerr;
        pubKeys.forEach(pubKey => {
            let request = tx.objectStore(objectStores.main).openCursor(pubKey);
            request.onerror = logerr;
            request.onsuccess = (event) => {
                const cursor = event.target.result;
                if (!cursor || cursor.value.date < date) {
                    let request = tx.objectStore(objectStores.main).put({ "pubKey": pubKey, "date": date });
                    request.onerror = logerr;
                    request.onsuccess = () => {
                        count++;
                    };
                }
            };
        })
        tx.oncomplete = function(event) {
            if(count > 0){
                updateCount(db, date, count);
            }
        }
    });
}

function updateCount(db, date, count){
    const tx = db.transaction([objectStores.mainCount], "readwrite");
    tx.onerror = logerr;
    let request = tx.objectStore(objectStores.mainCount).get(date);
    request.onerror = logerr;
    request.onsuccess = (event) => {
        const cursor = event.target.result;
        if (cursor) {
            count = count + cursor.count;
        }
        let request = tx.objectStore(objectStores.mainCount).put({ "date": date, "count": count });
        request.onerror = logerr;
    };
}

function deleteOldKeys(){
    connectDB(function(db){
        const tx = db.transaction([objectStores.main, objectStores.mainCount], "readwrite");
        tx.onerror = logerr;
        const keyRange = IDBKeyRange.bound(0, minDate);
        let request = tx.objectStore(objectStores.main).index("idx_date").openCursor(keyRange);
        request.onerror = logerr;
        request.onsuccess = (event) => {
            const cursor = event.target.result;
            if (cursor) {
                cursor.delete();
                cursor.continue();
            }
        };
        let requestCounts = tx.objectStore(objectStores.mainCount).openCursor(keyRange);
        requestCounts.onerror = logerr;
        requestCounts.onsuccess = (event) => {
            const cursor = event.target.result;
            if (cursor) {
                cursor.delete();
                cursor.continue();
            }
        };
    });
}

//bl:
function constructor(){
    dateNow = getDateIntByAge(0);

    // challenge-response: генерируем sessionHash один раз при старте воркера.
    // Живёт всё время работы воркера; Recipient должен подписать именно его.
    let randomBytes = new Uint8Array(32);
    crypto.getRandomValues(randomBytes);
    mySessionHash = bitcoinjs.crypto.hash256(bitcoinjs.Buffer.from(randomBytes));
    logerr("Session hash generated: " + mySessionHash.toString('hex').substring(0, 16) + "...");

    getSettings(function(params){
        let keyPair;
        limit = params.limit, maxAge = params.maxAge;
        if(!params.maxAge || params.maxAge === 0){
            maxAge = 30;
            setSettings("maxAge", maxAge);
        }else{
            postMessage("SETTINGS", { param: "maxAge", value: maxAge });
        }
        if(!params.limit || params.limit === 0){
            limit = 100000;
            setSettings("limit", limit);
        }else{
            postMessage("SETTINGS", { param: "limit", value: limit });
        }
        try {
            keyPair = bitcoinjs.ECPair.fromPrivateKey(bitcoinjs.Buffer.from(params.privateKey));
            myKeyPair = {publicKey: bitcoinjs.Buffer.from(keyPair.publicKey), privateKey: bitcoinjs.Buffer.from(keyPair.privateKey)};           
            if(keyPair){
                postMessage("SETTINGS", { param: "privateKey", value: genQRString(myKeyPair.privateKey) });
            }
        }catch(error) {
            keyPair = bitcoinjs.ECPair.makeRandom();
            myKeyPair = {publicKey: bitcoinjs.Buffer.from(keyPair.publicKey), privateKey: bitcoinjs.Buffer.from(keyPair.privateKey)};
            setSettings("privateKey", myKeyPair.privateKey);
        }

        minDate = getDateIntByAge(maxAge);
        defaultWsUri.channelId = myKeyPair.publicKey.toString('hex');
        
        //test_load();
        deleteOldKeys();
        getStat(function(res){
            postMessage("NETSTAT", res);
        });
        sendTo(defaultWsUri.url, defaultWsUri.channelId);
    });
}

function postMessage(type, data){
    self.clients.matchAll().then(clients => {
        clients.forEach(client => {
            client.postMessage({ type: type, data: data });
        });
    });
}

function updateSettings(params){
    if(params){
        if(typeof params.maxAge !== "undefined"){
            maxAge = (Number(params.maxAge) > 0 ? Number(params.maxAge) : 30);
            minDate = getDateIntByAge(maxAge);
            setSettings("maxAge", maxAge);
        }
        if(typeof params.limit !== "undefined"){
            limit = (Number(params.limit) > 0 ? Number(params.limit) : 100000);
            setSettings("limit", limit);
        }
        if(typeof params.privateKey !== "undefined"){
            let keyPair;
            try {
                keyPair = bitcoinjs.ECPair.fromPrivateKey(bitcoinjs.Buffer.from(params.privateKey, 'hex'));
                myKeyPair = {publicKey: bitcoinjs.Buffer.from(keyPair.publicKey), privateKey: bitcoinjs.Buffer.from(keyPair.privateKey)};
            }catch(error) {
                keyPair = bitcoinjs.ECPair.makeRandom();
                myKeyPair = {publicKey: bitcoinjs.Buffer.from(keyPair.publicKey), privateKey: bitcoinjs.Buffer.from(keyPair.privateKey)};
            }
            setSettings("privateKey", myKeyPair.privateKey);
        }
    }else{
        constructor();
    }
}

/*msg format:
From provider service:
age(1byte) + pubKeys(array of 20byte hash - similar bitcoin adress) + sig(array of 64byte)
From consumer service:
age(1byte)
*/
function generateAnswer(url, msg){
    let ws = getWSByUrl(url);
    if(ws && msg.byteLength >= 1){
        let request = [],
            age = bitcoinjs.Buffer.from(msg, 0, 1);
        if(age[0] >= 0 && age[0] <= maxAge){
            let date = getDateIntByAge(age[0]);
            if (ws.channelId === myKeyPair.publicKey){
                request.push(age);
                getRandomIntInclusive(date, function(offset){
                    getPubKeys(date, offset, limit, function(arr){
                        for (let i = 0; i < arr.length; i++) {
                            request.push(bitcoinjs.Buffer.from(arr[i]));
                        }
                        request.push(signMSG(request));
                        sendTo(url, bitcoinjs.Buffer.concat(request));
                    });
                });   
            }else{
                if(ws.lastAge === age[0] && msg.byteLength >= 85){
                    if(verifyMSG(ws.channelId, bitcoinjs.Buffer.from(msg, 0, msg.byteLength - 64), bitcoinjs.Buffer.from(msg, msg.byteLength - 64, msg.byteLength))){
                        let pubKeys = [];
                        for (let i = 0; i < limit && 1 + (i * 20) < msg.byteLength - 64; i++) {
                            pubKeys.push(bitcoinjs.Buffer.from(msg, 1 + (i * 20), 20));
                        }
                        insertPubKeys(pubKeys, date);
                        let nextAge = new Uint8Array(1);
                        nextAge.fill(ws.lastAge + 1);
                        ws.lastAge = nextAge[0];
                        sendTo(url, bitcoinjs.Buffer.from(nextAge, 0, 1));  
                    }
                }
            }
        }
    }
}

function initWS(url, msg, partnerSessionHash, onConnected){
    let websocket = new WebSocket(url);

    websocket.addEventListener("open", () => {
        logerr("CONNECTED");
        let wsEntry = {
            url: url, 
            channelId: bitcoinjs.Buffer.from(msg, 'hex'), 
            websocket: websocket, 
            lastAge: 0, 
            transport: "ws", 
            authenticated: false};
        websockets.push(wsEntry);
        
        if (partnerSessionHash) {
            let authPayload = buildAuthMessage(partnerSessionHash);
            let authMsg = msg + " " + authPayload;  // channelId + recipientPubKey + sig
            send(websocket, authMsg);
        } else {
            // Обычный режим (например, при self-connect в constructor) — просто channelId
            send(websocket, msg);
        }

        if (onConnected) onConnected(wsEntry);
    });

    websocket.addEventListener("close", () => {
        logerr("DISCONNECTED");
        websockets = websockets.filter(item => item.websocket !== websocket);
    });

    websocket.addEventListener("message", (e) => {
        // WebRTC signaling: обрабатываем SDP/ICE сообщения
        if (typeof e.data === "string") {
            if (e.data.length === 195) {
                handleAuthMessage(url, e.data);
            }
            // Другие текстовые сообщения — игнорируем (например, просто channelId)
        } else {
            // Бинарные данные — это сообщения протокола (age, pubKeys, etc.)
            logerr(`RECEIVED: ${e.data}`);
            generateAnswer(url, e.data);
        }
    });

    websocket.addEventListener("error", (e) => {
        logerr(`ERROR: ${e.data}`);
        websockets = websockets.filter(item => item.websocket !== websocket);
    });
}

function send(websocket, msg){
    if (msg !== null){
        // WebSocket и RTCDataChannel оба имеют метод send()
        websocket.send(msg);
    }
}

// sendTo: если соединение уже есть — отправляем; если нет — устанавливаем
function sendTo(url, msg){
    let item = getWSByUrl(url);
    if (item === undefined){
        initWS(url, msg);
    }else{
        send(item.websocket, msg);
    }
}

function getWSByUrl(url){
    return websockets.find(item => item.url === url);
}

// ═══════════════════════════════════════════════════════════════
// Auth-сообщение: Recipient доказывает владение ID при сетевом подключении
// ═══════════════════════════════════════════════════════════════

// buildAuthMessage: формирует текстовое сообщение для отправки при подключении
function buildAuthMessage(partnerSessionHash){
    let myPubKeyHex = myKeyPair.publicKey.toString('hex');
    let key = bitcoinjs.ECPair.fromPrivateKey(myKeyPair.privateKey);
    let sig = key.sign(partnerSessionHash);
    return myPubKeyHex + " " + sig.toString('hex');
}

// handleAuthMessage: вызывается на стороне Provider при получении текстового
// сообщения от Recipient'а. Парсит channelId + sig, проверяет подпись на
// mySessionHash, проверяет наличие ID в базе, показывает алерт.
// Возвращает true если auth прошёл, false если нет.
function handleAuthMessage(url, text){
    // Формат: "<pubKey hex 66 символов> <sig hex 128 символов>"
    // Длина: 66 + 1 + 128 = 195 символов
    if(text.length !== 195){
        return false;  // это не auth-сообщение
    }

    let recipientPubKey = bitcoinjs.Buffer.from(text.substring(0, 66), 'hex');
    let sig = bitcoinjs.Buffer.from(text.substring(67), 'hex');

    // Находим соединение для этого URL
    let ws = getWSByUrl(url);
    if(!ws){
        return false;
    }

    // Проверяем подпись: Recipient должен был подписать НАШ sessionHash
    if(!mySessionHash || !verifyMSG(recipientPubKey, mySessionHash, sig)){
        // Подпись недействительна — возможен мошенник
        ws.authenticated = false;
        postMessage("SYNC_ALERT", {alert: 0});
        return false;
    }

    // Подпись верна — проверяем, есть ли Recipient в нашей базе
    findPubKey(bitcoinjs.crypto.hash160(recipientPubKey), function(res){
        if(!res){
            // ID не найден — новичок
            ws.authenticated = false;
            postMessage("SYNC_ALERT", {alert: 1});
        }else{
            // Всё хорошо — Recipient прошёл проверку
            ws.authenticated = true;
            // Обновляем channelId на реальный pubKey Recipient'а
            ws.channelId = recipientPubKey;
            postMessage("SYNC_ALERT", {alert: 2});
        }
    });

    return true;
}

// ═══════════════════════════════════════════════════════════════
// genQRString: генерация QR с WebRTC параметрами и sessionHash
// ═══════════════════════════════════════════════════════════════

function genQRString(value){
    // mySessionHash уже сгенерирован в constructor() при старте воркера.
    // Здесь только используем его для формирования Provider QR.
    if (!mySessionHash) {
        // Защита: если genQRString вызван до constructor (не должно случаться)
        let randomBytes = new Uint8Array(32);
        crypto.getRandomValues(randomBytes);
        mySessionHash = bitcoinjs.crypto.hash256(bitcoinjs.Buffer.from(randomBytes));
    }

    let pubKeyHex = myKeyPair.publicKey.toString('hex');
    let sessionHashHex = mySessionHash.toString('hex');

    // Provider QR: pubKey + wsUrl + sessionHash
    let providerQR = pubKeyHex + " " + wsScheme + self.location.host + " " + sessionHashHex;

    // Recipient QR генерируется НЕ заранее, а только после сканирования Provider QR —
    // потому что Recipient должен подписать sessionHash Provider'а (partnerSessionHash),
    // а не свой собственный. Это суть challenge-response.
    // Здесь возвращаем пустую строку — UI должен дождаться сообщения RECIPIENT_QR_READY.
    let recipientQR = "";

    let privateKey = value.toString('hex');
    return {
        providerQR: providerQR, 
        recipientQR: recipientQR, 
        privateKey: privateKey
    };
}

// genRecipientQR: генерирует Recipient QR с подписью на sessionHash Provider'а.
// Вызывается после сканирования Provider QR (role === 0).
// partnerSessionHash — sessionHash из Provider QR партнёра.
function genRecipientQR(partnerSessionHash){
    let pubKeyHex = myKeyPair.publicKey.toString('hex');
    let sessionHashHex = partnerSessionHash.toString('hex');
    let key = bitcoinjs.ECPair.fromPrivateKey(myKeyPair.privateKey);
    // Подписываем sessionHash Provider'а — это и есть ответ на challenge
    let sig = key.sign(partnerSessionHash);
    return pubKeyHex + " " + sessionHashHex + " " + sig.toString('hex');
}

//utils:
function logerr(err){
    console.log(err);
}

function getDateIntByAge(age){
    const today = new Date(),
        pastDate = new Date(today);
    pastDate.setDate(today.getDate() - age);
    let year = pastDate.getFullYear(), 
        month = pastDate.getMonth() + 1, 
        day = pastDate.getDate();
    return (year * 10000) + (month * 100) + day;
}

function signMSG(msg){
    let hashMSG = bitcoinjs.crypto.hash256(msg); 
    let key = bitcoinjs.ECPair.fromPrivateKey(myKeyPair.privateKey);
    return key.sign(hashMSG);
}

function verifyMSG(publicKey, msg, sig){
    let hashMSG = bitcoinjs.crypto.hash256(msg);
    let key = bitcoinjs.ECPair.fromPublicKey(publicKey);
    return key.verify(hashMSG, sig);
}

//events:
self.addEventListener('message', event => {
    if (event.data) {
        let data = event.data.data;
        if(event.data.type === "SYNC"){
            if(data.role === 1){
                sendTo(defaultWsUri.url, defaultWsUri.channelId);                
            }else{
                // ═══ role === 0: МЫ Recipient, сканируем Provider QR партнёра ═══
                // Provider QR формат: <pubKey hex> ws://host | wss://host wrtc://peerId <sessionHash hex>
                // (схема в QR зависит от того, как развёрнут сервер Provider'а)
                // Разделяем по пробелам
                let parts = data.text.split(' ');
                // parts[0] = pubKey (66 символов)
                // parts[1] = ws://host или wss://host
                // parts[2] = wrtc://peerId
                // parts[3] = sessionHash (64 символа)
                if(parts.length >= 4 && /^wss?:\/\//.test(parts[1])){
                    let partnerPubKey = bitcoinjs.Buffer.from(parts[0], 'hex');
                    let wsUrl = parts[1];
                    // Предупреждение: QR со старым ws:// при открытии приложения по https —
                    // браузер заблокирует такое соединение как mixed content
                    if(wsUrl.startsWith("ws://") && self.location.protocol === "https:"){
                        logerr("WARNING: QR содержит ws://, а страница открыта по https — соединение будет заблокировано (mixed content)");
                    }
                    let wrtcUrl = parts[2];
                    let partnerSessionHash = bitcoinjs.Buffer.from(parts[3], 'hex');

                    // Добавляем pubKey Provider'а в свою базу
                    insertPubKeys([bitcoinjs.crypto.hash160(partnerPubKey)], dateNow);

                    let channelId = partnerPubKey.toString('hex');

                    // challenge-response: генерируем Recipient QR с подписью на
                    // sessionHash Provider'а (partnerSessionHash). Это ответ на challenge.
                    // Отправляем готовый QR в UI — Provider отсканирует его и проверит.
                    let recipientQR = genRecipientQR(partnerSessionHash);
                    postMessage("RECIPIENT_QR_READY", { recipientQR: recipientQR });

                    // Соединение: сначала WebRTC, при неудаче — WebSocket
                    // age=0 отправляем ВНУТРИ callback'а установки соединения,
                    // а не по setTimeout — иначе запрос уйдёт до установки и потеряется
                    initWS(wsUrl, channelId, partnerSessionHash, function onConnected(){
                        logerr("Connection established, sending age=0 request");
                        sendTo(wsUrl, bitcoinjs.Buffer.from(new Uint8Array(1).fill(0), 0, 1));
                    });

                    postMessage("SYNC_ALERT", {alert: 6});
                }else{
                    postMessage("SYNC_ALERT", {alert: 3});  // неверный формат QR
                }
            }
        }else if(event.data.type === "INIT"){
            updateSettings(event.data.data);
        }
    }
});

self.addEventListener("activate", (event) => {
    event.waitUntil(clients.claim());
});

/* tests:
 
//sign
signMSG("hello world", function(publicKey, msg, sig){
    let res = verifyMSG(publicKey, msg, sig);
    logerr(res);
});

//db load
*/
function test_load(){
    for (step = 0; step < maxAge; step++) {
        let date = getDateIntByAge(step);
        let arr = [];
        let maxCount = Math.random() * (10000 - 1) + 1;
        for (s = 0; s < maxCount; s++) {
            let keyPair = bitcoinjs.ECPair.makeRandom();
            let hash = bitcoinjs.crypto.hash160(keyPair.publicKey);
            arr.push(hash);
        }
        insertPubKeys(arr, date);
    }
}