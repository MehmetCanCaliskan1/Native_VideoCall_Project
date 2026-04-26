const { xml } = require('@xmpp/client');
const JitsiClient = require('./JitsiClient');

// Mock socket
const mockSocket = { emit: () => {} };

const client = new JitsiClient(mockSocket, 'testroom', 'testuser', 'meet.jit.si');

// Mock Jingle Offer with WebSocket
const jingleWithWs = xml('jingle', { action: 'session-initiate' });
const content = xml('content', { name: 'audio' });
const transport = xml('transport', { xmlns: 'urn:xmpp:jingle:transports:ice-udp:1' });
const ws = xml('web-socket', { xmlns: 'http://jitsi.org/protocol/colibri-ws', url: 'wss://test.ws/123' });

transport.append(ws);
content.append(transport);
jingleWithWs.append(content);

const url = client._findWebSocket(jingleWithWs);
console.log('Final Detected URL:', url);

// Debugging the tree
function dump(el, indent = '') {
    console.log(`${indent}${el.getName()} attrs: ${JSON.stringify(el.attrs)} children: ${el.getChildren().length}`);
    el.getChildren().forEach(c => dump(c, indent + '  '));
}
dump(jingleWithWs);

if (url === 'wss://test.ws/123') {
    console.log('✅ Test passed: WebSocket URL correctly detected.');
} else {
    console.log('❌ Test failed: WebSocket URL NOT detected.');
    process.exit(1);
}
