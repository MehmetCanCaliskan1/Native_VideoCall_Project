const { client, xml } = require('@xmpp/client');
const debug = require('@xmpp/debug');
const { v4: uuidv4 } = require('uuid');
const sdpTransform = require('sdp-transform');

class JitsiClient {
    constructor(socket, roomName, displayName, domain = 'meet.jit.si') {
        this.socket = socket;
        this.roomName = roomName.toLowerCase();
        this.displayName = displayName;
        this.domain = domain;

        // meet.jit.si üzerinde anonim giriş yapabilmek için "guest.meet.jit.si".
        this.authDomain = this.domain === 'meet.jit.si' ? `guest.${this.domain}` : this.domain;

        this.conferenceDomain = `conference.${this.domain}`;
        this.focusDomain = `focus.${this.domain}`;
        this.mucRoomJid = `${this.roomName}@${this.conferenceDomain}`;

        // Rastgele bir JID kullanıcısı
        this.uid = uuidv4().replace(/-/g, '').slice(0, 8);
        this.myJid = `${this.mucRoomJid}/${this.uid}`;

        this.xmpp = null;
        this.jingleSessionId = null;
        this.jicofoJid = null;
        this.boundJid = null; // XMPP bind sonucu alınan tam JID
        this.localSSRCs = {}; // { audio: [ssrc1, ...], video: [ssrc1, ...] }
        this.hasMucJoined = false; // Tek seferlik MUC join kontrolü
        this.isDisconnecting = false; // disconnect() çağrıldı mı kontrolü
    }

    connect() {
        // Jitsi'nin varsayılan WebSocket XMPP Endpoint'i.
        const serviceUrl = `wss://${this.domain}/xmpp-websocket?room=${this.roomName}`;

        this.xmpp = client({
            service: serviceUrl,
            domain: this.authDomain,
            // Jitsi'ye anonim bağlanmak için authDomain kullanılır.
        });

        // loglar
        debug(this.xmpp, true);

        this.xmpp.on('error', err => {
            console.error('XMPP Bağlantı Hatası ❌', err.toString());
        });

        this.xmpp.on('offline', () => {
            console.log('XMPP çevrimdışı 🔴');
        });

        this.xmpp.on('stanza', async (stanza) => {
            await this.handleXmppStanza(stanza);
        });

        this.xmpp.on('online', address => {
            if (this.isDisconnecting) {
                console.log(`Disconnect edildi, online event'i yoksayılıyor.`);
                return;
            }

            this.boundJid = address.toString();
            console.log(`XMPP'ye Bağlanıldı 🟢 Kendim: ${this.boundJid}`);
            this.socket.emit('gateway-status', { status: 'XMPP Connected' });

            // Sadece ilk kez bağlanınca MUC'a katıl (XMPP reconnect'te çift katılımı önler)
            if (!this.hasMucJoined) {
                this.hasMucJoined = true;
                this.joinMuc();
            } else {
                console.log('XMPP yeniden bağlantı - MUC join atlanıyor (çift katılımı önler)');
            }
        });

        this.xmpp.start().catch(console.error);
    }

    joinMuc() {
        console.log(`Odaya Katılınıyor MUC: ${this.mucRoomJid}`);

        // Başlangıçta kaynak bilgilerini bildiriyoruz (boş SourceInfo host'un kamerasini bloklar)
        const initialSourceInfo = {};
        initialSourceInfo[`${this.uid}-v0`] = { muted: false, videoType: 'camera' };
        initialSourceInfo[`${this.uid}-a0`] = { muted: false };

        // Jitsi'nin güncel sürümleri SourceInfo, codecList ve audiomuted/videomuted bekler
        const presenceMsg = xml('presence', { to: this.myJid },
            xml('x', { xmlns: 'http://jabber.org/protocol/muc' }),
            xml('c', { xmlns: 'http://jabber.org/protocol/caps', hash: 'sha-1', node: 'http://jitsi.org/jitsimeet', ver: 'dummy' }),
            xml('nick', { xmlns: 'http://jabber.org/protocol/nick' }, this.displayName),
            xml('stats-id', { xmlns: 'http://jitsi.org/jitmeet/stats' }, this.uid),
            // Desteklenen codec listesi
            xml('jitsi_participant_codecList', {}, 'vp8,vp9,h264'),
            // Audio/Video mute durumunu bildir (false = açık)
            xml('audiomuted', { xmlns: 'http://jitsi.org/jitmeet/audio' }, 'false'),
            xml('videomuted', { xmlns: 'http://jitsi.org/jitmeet/video' }, 'false'),
            // SourceInfo - başlangıçtan itibaren dolu gönder
            xml('SourceInfo', {}, JSON.stringify(initialSourceInfo))
        );

        this.xmpp.send(presenceMsg);

        // spesifik olarak bir konferans odası oluşturmasını/bizi dahil etmesini emrediyoruz:
        console.log(`Jicofo'dan Conference Allocate (IQ) talebi ediliyor...`);
        const allocateIq = xml('iq', { to: this.focusDomain, type: 'set', id: 'allocate1' },
            xml('conference', { xmlns: 'http://jitsi.org/protocol/focus', room: this.mucRoomJid })
        );
        this.xmpp.send(allocateIq);
    }

    // Session-accept sonrası presence güncelleme - video/audio kaynaklarının muted durumunu bildir
    updatePresenceWithSources() {
        const sourceInfo = {};
        sourceInfo[`${this.uid}-v0`] = { muted: false, videoType: 'camera' };
        sourceInfo[`${this.uid}-a0`] = { muted: false };

        console.log(`Presence güncelleniyor SourceInfo ile: ${JSON.stringify(sourceInfo)}`);

        const presenceUpdate = xml('presence', { to: this.myJid },
            xml('x', { xmlns: 'http://jabber.org/protocol/muc' }),
            xml('c', { xmlns: 'http://jabber.org/protocol/caps', hash: 'sha-1', node: 'http://jitsi.org/jitsimeet', ver: 'dummy' }),
            xml('nick', { xmlns: 'http://jabber.org/protocol/nick' }, this.displayName),
            xml('stats-id', { xmlns: 'http://jitsi.org/jitmeet/stats' }, this.uid), // Bazı Jitsi sürümleri bekler
            xml('jitsi_participant_codecList', {}, 'vp8,vp9,h264'),
            xml('audiomuted', { xmlns: 'http://jitsi.org/jitmeet/audio' }, 'false'),
            xml('videomuted', { xmlns: 'http://jitsi.org/jitmeet/video' }, 'false'),
            xml('SourceInfo', {}, JSON.stringify(sourceInfo))
        );

        this.xmpp.send(presenceUpdate);
    }

    // Gelen XMPP Paketlerini (Jingle/SDP) Yakala
    async handleXmppStanza(stanza) {
        // Presence error handling (conflict durumunda yeni UID ile tekrar dene)
        if (stanza.is('presence') && stanza.attr('type') === 'error') {
            const errorNode = stanza.getChild('error');
            if (errorNode && errorNode.getChild('conflict', 'urn:ietf:params:xml:ns:xmpp-stanzas')) {
                console.log('⚠️ Presence conflict! Yeni UID ile tekrar odaya katılınıyor...');
                this.uid = uuidv4().replace(/-/g, '').slice(0, 8);
                this.myJid = `${this.mucRoomJid}/${this.uid}`;
                setTimeout(() => this.joinMuc(), 500);
                return;
            }
        }

        if (stanza.is('iq')) {
            const type = stanza.attr('type');

            // IQ error'ları logla (debug amaçlı)
            if (type === 'error') {
                console.log(`⚠️ IQ Error alındı from=${stanza.attr('from')}, id=${stanza.attr('id')}`);
                return;
            }

            // Jicofo bizden yeteneklerimizi (RTP, Jingle vs) öğrenmek istediğinde:
            if (type === 'get') {
                const queryNode = stanza.getChild('query', 'http://jabber.org/protocol/disco#info');
                if (queryNode) {
                    console.log('Jicofo (veya oda) yeteneklerimizi sorguladı, Jingle desteklediğimizi iletiyoruz...');
                    const response = xml('iq', { to: stanza.attr('from'), id: stanza.attr('id'), type: 'result' },
                        xml('query', { xmlns: 'http://jabber.org/protocol/disco#info' },
                            xml('identity', { category: 'client', type: 'web', name: 'NativeApp Gateway' }),
                            xml('feature', { var: 'urn:xmpp:jingle:1' }),
                            xml('feature', { var: 'urn:xmpp:jingle:apps:rtp:1' }),
                            xml('feature', { var: 'urn:xmpp:jingle:apps:rtp:audio' }),
                            xml('feature', { var: 'urn:xmpp:jingle:apps:rtp:video' }),
                            xml('feature', { var: 'urn:xmpp:jingle:transports:ice-udp:1' }),
                            xml('feature', { var: 'urn:xmpp:jingle:apps:dtls:0' }),
                            xml('feature', { var: 'urn:xmpp:jingle:apps:rtp:msid:0' }),
                            xml('feature', { var: 'urn:xmpp:jingle:apps:rtp:ssma:0' }),
                            xml('feature', { var: 'urn:xmpp:jingle:apps:grouping:0' }),
                            xml('feature', { var: 'urn:ietf:rfc:5761' }), // rtcp-mux
                            xml('feature', { var: 'http://jitsi.org/protocol/audio-mute' }),
                            xml('feature', { var: 'http://jitsi.org/protocol/video-mute' }),
                            xml('feature', { var: 'http://jitsi.org/protocol/source-name' }), // KRİTİK: Modern Jitsi için şart
                            xml('feature', { var: 'http://jitsi.org/tcc' }), // Bandwidth yönetimi için
                            xml('feature', { var: 'urn:ietf:rfc:5888' }) // SDP Grouping (BUNDLE)
                        )
                    );
                    this.xmpp.send(response);
                    return;
                }
            }

            const jingleNode = stanza.getChild('jingle');

            // Eğer Jicofo bize bir görüşme (Offer) gönderdiyse
            if (jingleNode && jingleNode.attr('action') === 'session-initiate') {
                console.log('Jicofo (Jitsi) size bir OFFER gönderdi! 📹');

                this.jingleSessionId = jingleNode.attr('sid');
                const fromJicofoJid = stanza.attr('from'); // Örnek: focus@focus.meet.jit.si..
                this.jicofoJid = fromJicofoJid;

                // Jingle'dan WebRTC SDP'sine dönüşüm

                const sdpStringFromJicofo = this.convertJingleOfferToSdp(jingleNode);

                console.log('=== OLUŞTURULAN SDP OFFER ===');
                console.log(sdpStringFromJicofo.substring(0, 500));
                console.log('=== SDP OFFER SONU ===');

                this.socket.emit('webrtc-offer', {
                    from: 'jitsi-server',
                    offer: {
                        type: 'offer',
                        sdp: sdpStringFromJicofo
                    }
                });

                // XMPP Kuralları: "Offer'ı aldım" diye ufak bir 'result' dönmek zorundayız
                this.xmpp.send(xml('iq', { type: 'result', to: fromJicofoJid, id: stanza.attr('id') }));

            }

            // Eğer JVB yeni ICE adayları yolladıysa
            else if (jingleNode && jingleNode.attr('action') === 'transport-info') {
                console.log('Jitsi Sunucusundan ICE Candidate Alındı 🌐');
                jingleNode.getChildren('content').forEach(content => {
                    const transport = content.getChild('transport');
                    if (transport) {
                        transport.getChildren('candidate').forEach(c => {
                            // Basit bir candidate string yapısı oluşturuyoruz
                            const protocol = c.attr('protocol') ? c.attr('protocol').toUpperCase() : 'UDP';
                            const rawCandidate = `candidate:${c.attr('foundation')} ${c.attr('component')} ${protocol} ${c.attr('priority')} ${c.attr('ip')} ${c.attr('port')} typ ${c.attr('type')}`;

                            this.socket.emit('webrtc-ice', {
                                from: stanza.attr('from') || 'jitsi-server',
                                candidate: {
                                    candidate: rawCandidate,
                                    sdpMid: content.attr('name'),
                                    sdpMLineIndex: content.attr('name') === 'video' ? 1 : 0
                                }
                            });
                        });
                    }
                });

                // XMPP Kuralları: "ICE Candidate bilgilerini aldım" diye 'result' dönmeliyiz
                this.xmpp.send(xml('iq', { type: 'result', to: stanza.attr('from'), id: stanza.attr('id') }));
            }
            else if (jingleNode && (jingleNode.attr('action') === 'source-add' || jingleNode.attr('action') === 'source-remove')) {
                console.log(`Jitsi Sunucusundan '${jingleNode.attr('action')}' aksiyonu alındı! (Yeni kaynak eklendi/çıktı)`);
                // WebRTC istemcisine update notify
                const midSourceObj = {};
                jingleNode.getChildren('content').forEach(content => {
                    const mid = content.attr('name');
                    const desc = content.getChild('description');
                    if (desc) {
                        const ssrcs = desc.getChildren('source').map(s => s.attr('ssrc'));
                        midSourceObj[mid] = ssrcs;
                    }
                });

                this.socket.emit('jitsi-source-update', {
                    action: jingleNode.attr('action'),
                    sources: midSourceObj
                });

                this.xmpp.send(xml('iq', { type: 'result', to: stanza.attr('from'), id: stanza.attr('id') }));
            }
            // Diğer tüm Jingle aksiyonları için (session-info, vb.) hata dönmemesi adına result gönderelim
            else if (jingleNode && jingleNode.attr('action')) {
                console.log(`Jitsi Sunucusundan '${jingleNode.attr('action')}' aksiyonu alındı, kabul ediliyor.`);
                this.xmpp.send(xml('iq', { type: 'result', to: stanza.attr('from'), id: stanza.attr('id') }));
            }
        }
    }

    // Mobil Client'tan (Android/iOS) gelen "Answer"ı Jingle (XMPP) formatına çevirip Server'a yolla
    sendJingleAnswer(standardSdpString) {
        console.log('Mobil uygulamanızdan SDP Answer geldi, Jitsi\'ye XMPP formatında yollanıyor...');
        try {
            const sdpObj = sdpTransform.parse(standardSdpString);

            console.log('=== GELEN SDP ANSWER (ilk 500 karakter) ===');
            console.log(standardSdpString.substring(0, 500));
            console.log('=== SDP ANSWER SONU ===');

            // session-accept'e initiator ve responder ekle - Jitsi bunları bekler
            const jingleSessionAccept = xml('jingle', {
                xmlns: 'urn:xmpp:jingle:1',
                action: 'session-accept',
                sid: this.jingleSessionId,
                initiator: this.jicofoJid,
                responder: this.boundJid || this.myJid
            });

            if (sdpObj.media) {
                sdpObj.media.forEach(m => {
                    const content = xml('content', { name: m.mid, creator: 'initiator', senders: 'both' });

                    const description = xml('description', { xmlns: 'urn:xmpp:jingle:apps:rtp:1', media: m.type });
                    if (m.rtp) {
                        m.rtp.forEach(r => {
                            const ptAttrs = { id: r.payload.toString(), name: r.codec, clockrate: (r.rate || 90000).toString() };
                            if (r.encoding) ptAttrs.channels = r.encoding.toString();
                            const payloadNode = xml('payload-type', ptAttrs);

                            if (m.fmtp) {
                                const fmtp = m.fmtp.find(f => f.payload === r.payload);
                                if (fmtp && fmtp.config) {
                                    fmtp.config.split(';').forEach(param => {
                                        const parts = param.split('=');
                                        if (parts.length === 2) {
                                            payloadNode.append(xml('parameter', { name: parts[0].trim(), value: parts[1].trim() }));
                                        }
                                    });
                                }
                            }
                            if (m.rtcpFb) {
                                m.rtcpFb.filter(fb => fb.payload === r.payload).forEach(fb => {
                                    const attrs = { xmlns: 'urn:xmpp:jingle:apps:rtp:rtcp-fb:0', type: fb.type };
                                    if (fb.subtype) attrs.subtype = fb.subtype;
                                    payloadNode.append(xml('rtcp-fb', attrs));
                                });
                            }
                            description.append(payloadNode);
                        });
                    }

                    // rtcp-mux - Jitsi bunu bekler
                    if (m.rtcpMux) {
                        description.append(xml('rtcp-mux'));
                    }

                    if (m.ext) {
                        m.ext.forEach(ext => {
                            description.append(xml('rtp-hdrext', { xmlns: 'urn:xmpp:jingle:apps:rtp:rtp-hdrext:0', id: ext.value.toString(), uri: ext.uri }));
                        });
                    }

                    // SSRC bilgileri - Jitsi source naming convention: {uid}-v0, {uid}-a0
                    const sourceName = `${this.uid}-${m.type === 'video' ? 'v' : 'a'}0`;

                    if (m.ssrcs && m.ssrcs.length > 0) {
                        const ssrcObj = {};
                        m.ssrcs.forEach(s => {
                            if (!ssrcObj[s.id]) ssrcObj[s.id] = [];
                            ssrcObj[s.id].push(s);
                        });

                        // SSRC'leri kaydet (presence güncellemesi için)
                        if (!this.localSSRCs[m.type]) this.localSSRCs[m.type] = [];

                        Object.keys(ssrcObj).forEach(ssrcId => {
                            this.localSSRCs[m.type].push(ssrcId);

                            // Source'a name ve videoType attribute'ları ekle
                            const sourceAttrs = {
                                xmlns: 'urn:xmpp:jingle:apps:rtp:ssma:0',
                                ssrc: ssrcId,
                                name: sourceName
                            };
                            if (m.type === 'video') {
                                sourceAttrs.videoType = 'camera';
                            }
                            const source = xml('source', sourceAttrs);

                            // ssrc-info ekle (Jitsi'nin kullandığı özel element)
                            source.append(xml('ssrc-info', {
                                owner: this.uid,
                                xmlns: 'http://jitsi.org/jitmeet'
                            }));

                            ssrcObj[ssrcId].forEach(attr => {
                                source.append(xml('parameter', { name: attr.attribute, value: attr.value || '' }));
                            });
                            description.append(source);
                        });

                        console.log(`${m.type} için ${Object.keys(ssrcObj).length} SSRC bulundu, source name: ${sourceName}`);
                    }
                    if (m.ssrcGroups && m.ssrcGroups.length > 0) {
                        m.ssrcGroups.forEach(sg => {
                            const group = xml('ssrc-group', { xmlns: 'urn:xmpp:jingle:apps:rtp:ssma:0', semantics: sg.semantics });
                            if (sg.ssrcs) {
                                sg.ssrcs.split(' ').forEach(src => {
                                    group.append(xml('source', { ssrc: src }));
                                });
                            }
                            description.append(group);
                        });
                    }


                    const sessionUfrag = sdpObj.iceUfrag || (sdpObj.media && sdpObj.media[0] && sdpObj.media[0].iceUfrag);
                    const sessionPwd = sdpObj.icePwd || (sdpObj.media && sdpObj.media[0] && sdpObj.media[0].icePwd);

                    const ufrag = m.iceUfrag || sessionUfrag || sdpObj.iceUfrag;
                    const pwd = m.icePwd || sessionPwd || sdpObj.icePwd;
                    const transport = xml('transport', { xmlns: 'urn:xmpp:jingle:transports:ice-udp:1', ufrag: ufrag, pwd: pwd });

                    const sessionFp = sdpObj.fingerprint || (sdpObj.media && sdpObj.media[0] && sdpObj.media[0].fingerprint);
                    const sessionSetup = sdpObj.setup || (sdpObj.media && sdpObj.media[0] && sdpObj.media[0].setup);

                    const fp = m.fingerprint || sessionFp;
                    const setup = m.setup || sessionSetup || 'active';

                    if (fp) {
                        transport.append(xml('fingerprint', { xmlns: 'urn:xmpp:jingle:apps:dtls:0', hash: fp.type, setup: setup }, fp.hash));
                    }

                    content.append(description);
                    content.append(transport);
                    jingleSessionAccept.append(content);
                });
            }

            // WebRTC'den gelen BUNDLE (Multiplexing) grouping bilgisini Jingle formatında bildir.
            // Bu olmadan Jitsi ses ve videoyu aynı port üzerinden (ICE) eşleştiremez.
            if (sdpObj.groups && sdpObj.groups.length > 0) {
                sdpObj.groups.forEach(g => {
                    if (g.type === 'BUNDLE' || g.type === 'LS') {
                        const groupNode = xml('group', { xmlns: 'urn:xmpp:jingle:apps:grouping:0', semantics: g.type });
                        if (g.mids) {
                            String(g.mids).split(' ').forEach(mid => {
                                groupNode.append(xml('content', { name: mid }));
                            });
                        }
                        jingleSessionAccept.append(groupNode);
                    }
                });
            }

            const sessionAcceptIq = xml('iq', { to: this.jicofoJid, type: 'set', id: `answer${uuidv4().substring(0, 8)}` }, jingleSessionAccept);
            this.xmpp.send(sessionAcceptIq);
            console.log("Jingle Answer gönderildi (ICE, BUNDLE, source-name dahil!)");

            // Session-accept gönderdikten sonra presence'ı source bilgileriyle güncelle
            // Bu sayede Jitsi UI bizim videomuzu "muted" değil "active" olarak gösterir
            setTimeout(() => {
                this.updatePresenceWithSources();
            }, 500);

        } catch (error) {
            console.error("SDP Answer Jingle dönüştürme hatası: ", error);
        }
    }

    // Mobil Client'tan (Android) gelen ICE candidate'yi Jitsi'ye yolla
    sendIceCandidate(candidateObj) {
        console.log('Mobil ICE candidate XMPP\'ye çevrilip iletiliyor...');
        try {
            let candidateStr = candidateObj.candidate || candidateObj;
            if (!candidateStr.includes('candidate:')) return;

            const parsedSdp = sdpTransform.parse(`v=0\r\no=- 0 0 IN IP4 0.0.0.0\r\ns=-\r\nt=0 0\r\nm=audio 1 RTP/SAVPF 111\r\na=${candidateStr}`);
            if (parsedSdp.media && parsedSdp.media[0] && parsedSdp.media[0].candidates) {
                const parsedCandidate = parsedSdp.media[0].candidates[0];

                if (parsedCandidate) {
                    const transport = xml('transport', { xmlns: 'urn:xmpp:jingle:transports:ice-udp:1' },
                        xml('candidate', {
                            foundation: parsedCandidate.foundation,
                            component: parsedCandidate.component.toString(),
                            protocol: parsedCandidate.transport.toLowerCase(),
                            priority: parsedCandidate.priority.toString(),
                            ip: parsedCandidate.ip,
                            port: parsedCandidate.port.toString(),
                            type: parsedCandidate.type,
                            generation: '0',
                            network: '1'
                        })
                    );

                    const mid = candidateObj.sdpMid || 'audio';
                    const jingle = xml('jingle', { xmlns: 'urn:xmpp:jingle:1', action: 'transport-info', sid: this.jingleSessionId },
                        xml('content', { name: mid, creator: 'initiator' }, transport)
                    );

                    const iq = xml('iq', { to: this.jicofoJid, type: 'set', id: `ice${uuidv4().substring(0, 8)}` }, jingle);
                    this.xmpp.send(iq);
                }
            }
        } catch (error) {
            console.error("ICE Candidate gönderme hatası: ", error);
        }
    }

    convertJingleOfferToSdp(jingleNode) {
        try {
            const sdpObj = {
                version: 0,
                origin: { username: '-', sessionId: '0', sessionVersion: 0, netType: 'IN', ipVer: 4, address: '0.0.0.0' },
                name: '-',
                timing: { start: 0, stop: 0 },
                groups: [{ type: 'BUNDLE', mids: jingleNode.getChildren('content').map(c => c.attr('name')).join(' ') }],
                msidSemantic: { semantic: 'WMS', token: '*' },
                media: []
            };

            jingleNode.getChildren('content').forEach(content => {
                const desc = content.getChild('description');
                const transport = content.getChild('transport');

                if (!desc || !transport) return;

                const media = {
                    type: desc.attr('media'),
                    port: 9,
                    protocol: 'UDP/TLS/RTP/SAVPF',
                    payloads: '',
                    mid: content.attr('name'),
                    rtcpMux: 'rtcp-mux',
                    rtp: [],
                    fmtp: [],
                    ext: [],
                    candidates: [],
                    connection: { version: 4, ip: '0.0.0.0' },
                    direction: 'sendrecv'
                };

                media.iceUfrag = transport.attr('ufrag');
                media.icePwd = transport.attr('pwd');
                media.iceOptions = "trickle";

                const fp = transport.getChild('fingerprint');
                if (fp) {
                    media.fingerprint = { type: fp.attr('hash'), hash: fp.getText() };
                    media.setup = fp.attr('setup') || 'actpass';
                }

                transport.getChildren('candidate').forEach(c => {
                    media.candidates.push({
                        foundation: c.attr('foundation'),
                        component: parseInt(c.attr('component') || '1'),
                        transport: (c.attr('protocol') || 'udp').toUpperCase(),
                        priority: parseInt(c.attr('priority') || '1'),
                        ip: c.attr('ip'),
                        port: parseInt(c.attr('port') || '1'),
                        type: c.attr('type') || 'host'
                    });
                });

                const payloadTypes = desc.getChildren('payload-type');
                media.payloads = payloadTypes.map(p => p.attr('id')).join(' ');

                payloadTypes.forEach(p => {
                    const id = parseInt(p.attr('id'));
                    media.rtp.push({
                        payload: id,
                        codec: p.attr('name'),
                        rate: parseInt(p.attr('clockrate') || '90000'),
                        encoding: p.attr('channels') ? parseInt(p.attr('channels')) : null
                    });

                    let fmtpParams = [];
                    p.getChildren('parameter').forEach(param => {
                        fmtpParams.push(`${param.attr('name')}=${param.attr('value')}`);
                    });
                    if (fmtpParams.length > 0) {
                        media.fmtp.push({
                            payload: id,
                            config: fmtpParams.join(';')
                        });
                    }

                    p.getChildren('rtcp-fb').forEach(rtcp => {
                        const fb = { payload: id, type: rtcp.attr('type') };
                        if (rtcp.attr('subtype')) fb.subtype = rtcp.attr('subtype');
                        media.rtcpFb = media.rtcpFb || [];
                        media.rtcpFb.push(fb);
                    });
                });

                desc.getChildren('rtp-hdrext').forEach(ext => {
                    media.ext.push({
                        value: parseInt(ext.attr('id')),
                        uri: ext.attr('uri')
                    });
                });

                const ssrcs = desc.getChildren('source');
                if (ssrcs.length > 0) {
                    media.ssrcs = [];
                    ssrcs.forEach(src => {
                        const ssrcVal = parseInt(src.attr('ssrc'));
                        src.getChildren('parameter').forEach(param => {
                            media.ssrcs.push({
                                id: ssrcVal,
                                attribute: param.attr('name'),
                                value: param.attr('value')
                            });
                        });
                    });
                }

                const ssrcGroups = desc.getChildren('ssrc-group');
                if (ssrcGroups.length > 0) {
                    media.ssrcGroups = [];
                    ssrcGroups.forEach(sg => {
                        media.ssrcGroups.push({
                            semantics: sg.attr('semantics'),
                            ssrcs: sg.getChildren('source').map(s => s.attr('ssrc')).join(' ')
                        });
                    });
                }

                sdpObj.media.push(media);
            });

            return sdpTransform.write(sdpObj);
        } catch (error) {
            console.error("SDP dönüştürme hatası: ", error);
            return "v=0\r\no=- 0 0 IN IP4 0.0.0.0\r\ns=-\r\nt=0 0\r\n";
        }
    }

    disconnect() {
        this.isDisconnecting = true;
        this.hasMucJoined = false;
        if (this.xmpp) {
            console.log('Jitsi\'den çıkılıyor...');
            try {
                // Jicofo'ya odadan çıktığımızı presence type='unavailable' ile söyleriz
                this.xmpp.send(xml('presence', { to: this.myJid, type: 'unavailable' }));
                this.xmpp.stop();
            } catch(e) {
                console.error('Disconnect sırasında hata (normal):', e.message);
            }
            this.xmpp = null;
        }
    }
}

module.exports = JitsiClient;
