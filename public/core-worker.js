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
    defaultWsUri = {url: "ws://" + self.location.host, channelId: null}, 
    limit = 0, maxAge = 0, minDate = 0, dateNow = 0, websockets = [];

// WebRTC: таймаут ожидания установки data channel (мс)
var WEBRTC_TIMEOUT = 5000;

constructor();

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
            let authPayload = buildAuthPayload(partnerSessionHash);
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
            // WebRTC signaling: обрабатываем SDP/ICE сообщения
            if (e.data.startsWith("WRTC_")) {
                handleWebRTCSignaling(url, e.data);
            }
            // Auth-сообщение от Recipient: channelId + sign(sessionHash)
            // Длина: 66 (pubKey) + 1 (пробел) + 128 (sig) = 195 символов
            else if (e.data.length === 195) {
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

// ═══════════════════════════════════════════════════════════════
// WebRTC: установка data channel с signalling через WebSocket
// ═══════════════════════════════════════════════════════════════

// Соединение по WebRTC: сначала пробуем peer-to-peer, при неудаче fallback на WS
function initWebRTC(wsUrl, wrtcUrl, channelId, partnerSessionHash, onFallback, onConnected){
    let peerId = wrtcUrl.replace("wrtc://", "");
    let pc = null;
    let dataChannel = null;
    let fallbackCalled = false;
    let connected = false;

    logerr("WRTC: trying WebRTC to " + peerId);

    // STUN-сервер (бесплатный, от Google)
    let pcConfig = {
        iceServers: [{ urls: "stun:stun.l.google.com:19302" }]
    };

    pc = new RTCPeerConnection(pcConfig);

    // Создаём data channel
    dataChannel = pc.createDataChannel("liquid", { ordered: true });

    dataChannel.onopen = function() {
        logerr("WRTC: data channel OPEN");
        connected = true;
        // Регистрируем WebRTC-соединение в общем списке
        let wrtcEntry = {
            url: wsUrl,  // используем wsUrl как ключ для совместимости
            channelId: bitcoinjs.Buffer.from(channelId, 'hex'),
            websocket: dataChannel,  // dataChannel вместо WebSocket
            lastAge: 0,
            transport: "webrtc",
            pc: pc,  // сохраняем RTCPeerConnection для очистки
            authenticated: false
        };
        websockets.push(wrtcEntry);
        let authMsg = buildAuthMessage(partnerSessionHash);
        dataChannel.send(authMsg);

        if (onConnected) onConnected(wrtcEntry);
    };

    dataChannel.onmessage = function(event) {
        // Бинарные данные — это сообщения протокола (age, pubKeys, etc.)
        // Текстовые — игнорируем (это signalling)
        if (event.data instanceof ArrayBuffer || event.data instanceof Blob) {
            generateAnswer(wsUrl, event.data);
        } else if (typeof event.data === "string") {
            // WebRTC signaling
            if (event.data.startsWith("WRTC_")) {
                handleWebRTCSignaling(wsUrl, event.data);
            }
            // Auth-сообщение от Recipient: channelId + sign(sessionHash)
            else if (event.data.length === 195) {
                handleAuthMessage(wsUrl, event.data);
            }
        }
    };

    dataChannel.onclose = function() {
        logerr("WRTC: data channel CLOSED");
        websockets = websockets.filter(item => item.websocket !== dataChannel);
    };

    dataChannel.onerror = function(e) {
        logerr("WRTC: data channel ERROR: " + e);
    };

    // Обработка входящих ICE candidates (для ответной стороны)
    pc.onicecandidate = function(event) {
        if (event.candidate) {
            // Отправляем candidate через WS-сервер как signalling
            let ws = getWSByUrl(wsUrl);
            if (ws && ws.transport === "ws") {
                ws.websocket.send("WRTC_ICE:" + JSON.stringify(event.candidate));
            }
        }
    };

    // Обработка входящего data channel (когда мы — Provider, а к нам подключаются)
    pc.ondatachannel = function(event) {
        let incomingChannel = event.channel;
        incomingChannel.onopen = function() {
            logerr("WRTC: incoming data channel OPEN");
            connected = true;
        };
        incomingChannel.onmessage = dataChannel.onmessage;
        incomingChannel.onclose = dataChannel.onclose;
        dataChannel = incomingChannel;
    };

    // Создаём offer и отправляем через WS как signalling
    pc.createOffer().then(function(offer) {
        return pc.setLocalDescription(offer);
    }).then(function() {
        // Подключаемся к WS для signalling
        let signalingWs = new WebSocket(wsUrl);
        let offerSent = false;

        signalingWs.addEventListener("open", function() {
            logerr("WRTC: signalling WS connected, sending offer");
            // Регистрируемся на канале
            signalingWs.send(channelId);
            // Отправляем offer
            signalingWs.send("WRTC_OFFER:" + JSON.stringify(pc.localDescription));
            offerSent = true;
        });

        signalingWs.addEventListener("message", function(event) {
            if (typeof event.data !== "string") return;
            if (event.data.startsWith("WRTC_ANSWER:")) {
                let answer = JSON.parse(event.data.substring("WRTC_ANSWER:".length));
                pc.setRemoteDescription(new RTCSessionDescription(answer));
            } else if (event.data.startsWith("WRTC_ICE:")) {
                let candidate = JSON.parse(event.data.substring("WRTC_ICE:".length));
                pc.addIceCandidate(new RTCIceCandidate(candidate));
            }
        });

        signalingWs.addEventListener("error", function(e) {
            logerr("WRTC: signalling WS error");
            if (!connected && !fallbackCalled) {
                fallbackCalled = true;
                logerr("WRTC: fallback to WebSocket");
                onFallback();
            }
        });

        // Таймаут: если WebRTC не установился за WEBRTC_TIMEOUT мс — fallback
        setTimeout(function() {
            if (!connected && !fallbackCalled) {
                fallbackCalled = true;
                logerr("WRTC: timeout, fallback to WebSocket");
                try { pc.close(); } catch(e) {}
                try { signalingWs.close(); } catch(e) {}
                onFallback();
            }
        }, WEBRTC_TIMEOUT);
    }).catch(function(err) {
        logerr("WRTC: createOffer failed: " + err);
        if (!fallbackCalled) {
            fallbackCalled = true;
            onFallback();
        }
    });
}

// Обработка WebRTC signaling-сообщений на стороне Provider (получатель соединения)
function handleWebRTCSignaling(url, signalingMsg) {
    let ws = getWSByUrl(url);
    if (!ws) return;

    if (signalingMsg.startsWith("WRTC_OFFER:")) {
        // Это входящий offer от Recipient — мы Provider, отвечаем
        let offer = JSON.parse(signalingMsg.substring("WRTC_OFFER:".length));
        let pc = new RTCPeerConnection({
            iceServers: [{ urls: "stun:stun.l.google.com:19302" }]
        });

        // СОХРАНЯЕМ pc в объекте соединения — теперь ICE candidates его найдут
        ws.pc = pc;

        pc.ondatachannel = function(event) {
            let incomingChannel = event.channel;
            incomingChannel.onopen = function() {
                logerr("WRTC: Provider side — incoming data channel OPEN");
                // Заменяем WS-соединение на WebRTC data channel
                ws.websocket = incomingChannel;
                ws.transport = "webrtc";
            };
            incomingChannel.onmessage = function(event) {
                if (event.data instanceof ArrayBuffer || event.data instanceof Blob) {
                    generateAnswer(url, event.data);
                }
            };
            incomingChannel.onclose = function() {
                logerr("WRTC: Provider side — data channel closed");
                // Закрываем pc и удаляем соединение
                try { pc.close(); } catch(e) {}
                websockets = websockets.filter(item => item !== ws);
            };
        };

        pc.onicecandidate = function(event) {
            if (event.candidate) {
                ws.websocket.send("WRTC_ICE:" + JSON.stringify(event.candidate));
            }
        };

        pc.setRemoteDescription(new RTCSessionDescription(offer)).then(function() {
            return pc.createAnswer();
        }).then(function(answer) {
            return pc.setLocalDescription(answer);
        }).then(function() {
            ws.websocket.send("WRTC_ANSWER:" + JSON.stringify(pc.localDescription));
        }).catch(function(err) {
            logerr("WRTC: Provider side — answer failed: " + err);
        });
    } else if (signalingMsg.startsWith("WRTC_ICE:")) {
        // Входящий ICE candidate — теперь pc доступен через ws.pc
        if (ws.pc) {
            try {
                let candidate = JSON.parse(signalingMsg.substring("WRTC_ICE:".length));
                ws.pc.addIceCandidate(new RTCIceCandidate(candidate));
            } catch(err) {
                logerr("WRTC: Provider side — addIceCandidate failed: " + err);
            }
        }
    }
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

// connectToProvider: сначала WebRTC, при неудаче — WebSocket
function connectToProvider(wsUrl, wrtcUrl, channelId, partnerSessionHash, onConnected){
    initWebRTC(wsUrl, wrtcUrl, channelId, partnerSessionHash, function onFallback() {
        // WebRTC не удался — используем обычный WebSocket
        logerr("Fallback: connecting via WebSocket to " + wsUrl);
        initWS(wsUrl, channelId, partnerSessionHash, onConnected);
    }, onConnected);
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

    // Provider QR: pubKey + wsUrl + wrtcUrl + sessionHash
    // wrtc://peerId — peerId = первые 16 байт pubKey (как идентификатор для WebRTC)
    let peerId = pubKeyHex.substring(0, 32);
    let providerQR = pubKeyHex + " ws://" + self.location.host + " wrtc://" + peerId + " " + sessionHashHex;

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
        if(event.data.type === "SYNC" && data.text.length > 74){
            let pubKey = bitcoinjs.Buffer.from(data.text.substring(0, 66), 'hex');
            if(data.role === 1){
                // ═══ role === 1: МЫ Provider, сканируем Recipient QR партнёра ═══
                // Recipient QR формат: <pubKey hex> <sessionHash hex> <sig hex>
                // pubKey: 66 символов, пробел, sessionHash: 64 символа, пробел, sig: 128 символов
                // Итого: 66 + 1 + 64 + 1 + 128 = 260 символов
                if(data.text.length === 260){
                    let partnerSessionHash = bitcoinjs.Buffer.from(data.text.substring(67, 131), 'hex');
                    let sig = bitcoinjs.Buffer.from(data.text.substring(132), 'hex');
                    findPubKey(bitcoinjs.crypto.hash160(pubKey), function(res){
                        // challenge-response, шаг 1: проверяем, что Recipient подписал
                        // ИМЕННО НАШ sessionHash (тот, что мы выдали в своём Provider QR).
                        // Без этой проверки мошенник может сгенерировать свой sessionHash,
                        // подписать его своим ключом и пройти проверку.
                        if(!mySessionHash || !partnerSessionHash.equals(mySessionHash)){
                            postMessage("SYNC_ALERT", {alert: 0});  // сессия не совпала — мошенник или устаревший QR
                        // challenge-response, шаг 2: проверяем подпись на sessionHash
                        }else if(!verifyMSG(pubKey, partnerSessionHash, sig)){
                            postMessage("SYNC_ALERT", {alert: 0});  // подпись недействительна — возможен мошенник
                        }else if(!res){
                            postMessage("SYNC_ALERT", {alert: 1});  // ID не найден в базе
                        }else{
                            sendTo(defaultWsUri.url, defaultWsUri.channelId);
                            postMessage("SYNC_ALERT", {alert: 2});  // всё хорошо
                        }
                    });
                }else{
                    postMessage("SYNC_ALERT", {alert: 3});  // неверный формат QR
                }
            }else{
                // ═══ role === 0: МЫ Recipient, сканируем Provider QR партнёра ═══
                // Provider QR формат: <pubKey hex> ws://host wrtc://peerId <sessionHash hex>
                // Разделяем по пробелам
                let parts = data.text.split(' ');
                // parts[0] = pubKey (66 символов)
                // parts[1] = ws://host
                // parts[2] = wrtc://peerId
                // parts[3] = sessionHash (64 символа)
                if(parts.length >= 4){
                    let partnerPubKey = bitcoinjs.Buffer.from(parts[0], 'hex');
                    let wsUrl = parts[1];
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
                    connectToProvider(wsUrl, wrtcUrl, channelId, partnerSessionHash, function onConnected(connEntry){
                        logerr("Connection established (" + connEntry.transport + "), sending age=0 request");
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