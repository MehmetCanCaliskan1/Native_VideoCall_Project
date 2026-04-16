const sdpTransform = require('sdp-transform');
const sdpObj = {
  version: 0,
  origin: { username: '-', sessionId: '0', sessionVersion: 1, netType: 'IN', ipVer: 4, address: '0.0.0.0' },
  name: '-',
  media: [
    {
      type: 'application',
      port: 9,
      protocol: 'UDP/DTLS/SCTP',
      payloads: 'webrtc-datachannel',
      mid: 'data',
      sctpPort: 5000
    }
  ]
};
console.log(sdpTransform.write(sdpObj));
