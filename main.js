const express = require('express');
const http = require('http');
const https = require('https');
const fs = require('fs');
const WebSocket = require('ws');
const path = require('path');

const app = express();
let server;
if (process.env.TLS_KEY && process.env.TLS_CERT) {
  server = https.createServer({
    key: fs.readFileSync(process.env.TLS_KEY),
    cert: fs.readFileSync(process.env.TLS_CERT)
  }, app);
  console.log('TLS enabled (wss mode)');
} else {
  server = http.createServer(app);
  console.log('Plain HTTP (ws mode)');
}
const wss = new WebSocket.Server({ server }); // Attach WebSocket server to the same HTTP(S) server

const PORT = process.env.PORT || 3000;

// Serve static files from the 'public' directory
app.use(express.static(path.join(__dirname, 'public')));

// WebSocket connection handling
wss.on('connection', function connection(ws, req) {
  ws.isAlive = true;
  ws.channels = [];  // массив каналов клиента (hex-строки channelId)
  ws.on('pong', function() { ws.isAlive = true; });

  ws.on('message', function message(data, isBinary) {
    if (isBinary) {
      // Бинарные сообщения протокола (age/pubKeys/sig): первые 33 байта —
      // channelId (pubKey канала), остальное — payload. Маршрутизация по
      // каналу из префикса: всем участникам канала, кроме отправителя.
      if (data.length > 33) {
        let channelId = data.slice(0, 33).toString('hex');
        wss.clients.forEach(function each(client) {
          if (client !== ws && client.readyState === WebSocket.OPEN && client.channels.includes(channelId)) {
            client.send(data, { binary: true });
          }
        });
      }
    } else {
      // Текстовое сообщение
      let text = data.toString();
      let spaceIdx = text.indexOf(' ');

      if (spaceIdx < 0) {
        // ADD channel: добавить канал, если его ещё нет у этого клиента
        if (!ws.channels.includes(text)) {
          ws.channels.push(text);
          console.log(`Provider entered channel ${text}`);
        } else {
          console.log(`Provider already in channel ${text}, skip`);
        }
      } else {
        // Auth-сообщение: "channelId recipientPubKey sign(sessionHash)"
        // Добавляем канал (если его ещё нет) и пересылаем сообщение ЦЕЛИКОМ
        // участникам канала: воркер-владелец канала проверит channelId и
        // обработает auth, со-консьюмеры молча проигнорируют чужой канал
        let channelId = text.substring(0, spaceIdx);
        if (!ws.channels.includes(channelId)) {
          ws.channels.push(channelId);
        }
        console.log(`Recipient entered channel ${channelId} with auth`);
        wss.clients.forEach(function each(client) {
          if (client !== ws && client.readyState === WebSocket.OPEN && client.channels.includes(channelId)) {
            client.send(text);
          }
        });
      }
    }
  });

  ws.on('close', function close() {
    console.log('disconnected');
  });
});

const PING_INTERVAL = 30000;
const pingInterval = setInterval(function ping() {
  wss.clients.forEach(function each(ws) {
    if (ws.isAlive === false) return ws.terminate();
    ws.isAlive = false;
    ws.ping();
  });
}, PING_INTERVAL);

wss.on('close', function close() {
  clearInterval(pingInterval);
});

process.on('SIGTERM', function() {
  console.log('SIGTERM: closing WebSocket clients and server');
  clearInterval(pingInterval);
  wss.clients.forEach(function each(client) {
    client.close();
  });
  server.close(function() {
    process.exit(0);
  });
});

// Start the server
server.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});