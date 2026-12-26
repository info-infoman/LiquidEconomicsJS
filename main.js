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
  ws.on('pong', function() { ws.isAlive = true; });

  ws.on('message', function message(data, isBinary) {
    if (isBinary) {
      // Binary: forward to channel members (age/pubKeys/sig protocol messages)
      wss.clients.forEach(function each(client) {
        if (client !== ws && client.readyState === WebSocket.OPEN && client.channelId === ws.channelId) {
          client.send(data, { binary: true });
        }
      });
    } else {
      // Text message
      let text = data.toString();

      // WebRTC signaling: forward to channel members (WRTC_OFFER, WRTC_ANSWER, WRTC_ICE)
      if (text.startsWith("WRTC_")) {
        wss.clients.forEach(function each(client) {
          if (client !== ws && client.readyState === WebSocket.OPEN && client.channelId === ws.channelId) {
            client.send(text);
          }
        });
        return;
      }

      // Channel setup + auth message
      if (!ws.channelId) {
        // First text message from this client
        let spaceIdx = text.indexOf(' ');
        if (spaceIdx > 0) {
          // Auth message format: "providerPubKey recipientPubKey sign(sessionHash)"
          // First part = channelId (Provider's pubKey) — for routing
          // Rest = auth payload to forward to Provider
          ws.channelId = text.substring(0, spaceIdx);
          let authPayload = text.substring(spaceIdx + 1);
          console.log(`Client entered channel ${ws.channelId} with auth`);

          // Forward auth payload to Provider on the same channel
          // authPayload = "recipientPubKey sign(sessionHash)" (195 chars)
          wss.clients.forEach(function each(client) {
            if (client !== ws && client.readyState === WebSocket.OPEN && client.channelId === ws.channelId) {
              client.send(authPayload);
            }
          });
        } else {
          // Simple channelId (Provider self-connect): "providerPubKey"
          ws.channelId = text;
          console.log(`Client entered channel ${text}`);
        }
      } else {
        // Subsequent text messages: forward to channel members
        // (covers any future text-based protocol messages)
        wss.clients.forEach(function each(client) {
          if (client !== ws && client.readyState === WebSocket.OPEN && client.channelId === ws.channelId) {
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