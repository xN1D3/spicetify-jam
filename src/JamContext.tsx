
import React, { createContext, useContext, useState, useEffect, useRef, useCallback } from 'react';
import Peer, { DataConnection } from 'peerjs';
import { localAudio, canPlayAudioFile, detectMimeType } from './services/LocalAudioEngine';
import { checkForAutoUpdate, compareVersions } from './updater';

interface TrackInfo {
    title: string;
    artist: string;
    artUrl: string;
    uri?: string;
    uid?: string;
    isManual?: boolean;
    isCustom?: boolean;
    isLocalAudio?: boolean;
    localId?: string;
    duration?: number;
    addedBy?: { name: string; image: string };
}
export const CURRENT_JAM_VERSION = '1.7.8';
export const CURRENT_PATCH = 0;

export interface Member {
    id: string;
    name: string;
    isHost?: boolean;
    image?: string;
    status?: 'active' | 'reconnecting' | 'disconnected';
    version?: string;
}
export interface LastSessionInfo {
    role: 'host' | 'guest';
    jamId: string;
    hostName?: string;
}

export interface ChatMessage {
    id: string;
    text: string;
    sender: { name: string; image: string; isHost?: boolean };
    ts: number;
    isOutgoing?: boolean;
    isRead?: boolean;
    readBy?: string[];
}

interface JamState {
    isHost: boolean; jamId: string; members: Member[]; connected: boolean; error: string | null;
    nowPlaying: TrackInfo | null; hostName: string; queue: TrackInfo[];
    guestControls: boolean; guestCreateSong: boolean; localAudioEnabled: boolean; isPlaying: boolean; progress: number; duration: number; ping: number;
    updateAvailable: boolean;
    applyUpdate: () => void;
    reconnecting: boolean;
    savedHostId: string | null;
    savedSession: LastSessionInfo | null;
    chatMessages: ChatMessage[];
    sendChatMessage: (text: string) => void;
    latestChatSender: { name: string; image: string } | null;
    unreadChatCount: number;
    markChatRead: () => void;
    resumeSession: () => Promise<void>;
    startJam: (requestedId?: string) => Promise<void>; joinJam: (id: string, name?: string) => Promise<void>;
    leaveJam: (clearSavedSession?: boolean) => void; addToQueue: (uri: string | string[], sender?: { name: string; image: string }, preloadedMeta?: TrackInfo) => void; removeFromQueue: (uri: string, uid?: string) => void;
    addCustomTrack: (title: string, artist?: string) => void;
    addLocalFileTrack: (file: File) => Promise<boolean>;
    moveInQueue: (from: number, to: number) => void; requestSync: () => void;
    jumpToTrack: (uri: string) => void; seekTo: (ms: number) => void;
    kickMember: (id: string) => void; toggleGuestControls: () => void; toggleGuestCreateSong: () => void; toggleLocalAudio: () => void;
    play: () => void; pause: () => void; next: () => void; prev: () => void;
}

// WebRTC ICE servers: Fast STUN + Cloudflare Realtime TURN (via Worker) + Metered/ExpressTURN fallback
const CF_TURN_WORKER_URL = 'https://jam-turn.got-jakkrit0.workers.dev';
const CF_ICE_TTL_MS = 3600_000; // 1 hour client-side cache (Worker issues 24h TTL credentials)
let _cachedCfIce: RTCIceServer[] | null = null;
let _cachedCfIceTs = 0;

const _baseStun = (): RTCIceServer[] => [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: 'stun:stun.relay.metered.ca:80' },
];

const _fallbackTurn = (): RTCIceServer[] => [
    // Metered Global TURN Relay Fallback (UDP/TCP/TLS)
    { urls: 'turn:global.relay.metered.ca:80', username: '4558994dd238811ed803d7a0', credential: 'mK0bgvj+PvkQM168' },
    { urls: 'turn:global.relay.metered.ca:80?transport=tcp', username: '4558994dd238811ed803d7a0', credential: 'mK0bgvj+PvkQM168' },
    { urls: 'turn:global.relay.metered.ca:443', username: '4558994dd238811ed803d7a0', credential: 'mK0bgvj+PvkQM168' },
    { urls: 'turns:global.relay.metered.ca:443?transport=tcp', username: '4558994dd238811ed803d7a0', credential: 'mK0bgvj+PvkQM168' },

    // ExpressTURN Secondary Fallback (UDP/TCP)
    { urls: 'turn:free.expressturn.com:3478?transport=udp', username: '000000002113113100', credential: 'tH2Ay2gmdyl1UxEuV5n79YUIvI0=' },
    { urls: 'turn:free.expressturn.com:3478?transport=tcp', username: '000000002113113100', credential: 'tH2Ay2gmdyl1UxEuV5n79YUIvI0=' },
];

const fetchCloudflareIce = async (): Promise<RTCIceServer[]> => {
    const now = Date.now();
    if (_cachedCfIce && now - _cachedCfIceTs < CF_ICE_TTL_MS) return _cachedCfIce;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
        const res = await fetch(CF_TURN_WORKER_URL, { signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        const servers = Array.isArray(data?.iceServers)
            ? data.iceServers
            : data?.iceServers
                ? [data.iceServers]
                : [];
        if (servers.length > 0) {
            _cachedCfIce = servers;
            _cachedCfIceTs = now;
            return servers;
        }
    } catch (e) {
        console.warn('[Jam] Cloudflare TURN fetch failed, using fallback relays:', e);
    } finally {
        clearTimeout(timer);
    }
    return [];
};

const getPeerConfig = async () => {
    const cfIce = await fetchCloudflareIce();
    const iceServers: RTCIceServer[] = [
        ..._baseStun(),
        ...cfIce,
        ..._fallbackTurn(),
    ];
    return { config: { iceServers, iceCandidatePoolSize: 10 }, debug: 0 };
};

const fmtImg = (u?: string): string => {
    if (!u) return '';
    if (u.startsWith('https://')) return u;
    if (u.startsWith('spotify:image:')) return `https://i.scdn.co/image/${u.slice(14)}`;
    return '';
};

const fetchUserAsync = async (): Promise<{ name: string; image: string }> => {
    let name = '';
    let image = '';

    try {
        const user = await (Spicetify as any).Platform?.UserAPI?.getUser();
        if (user) {
            if (user.displayName) name = user.displayName;
            image = fmtImg(user.images?.[0]?.url || user.images?.[0] || user.imageUrl || user.avatar || '');
        }
    } catch { }

    if (!name || !image) {
        try {
            const res = await (Spicetify as any).CosmosAsync.get('sp://identity/v1/profile');
            if (res) {
                if (!name) name = res.displayName || res.name || '';
                if (!image) image = fmtImg(res.imageUrl || res.image || res.images?.[0]?.url || '');
            }
        } catch { }
    }

    if (!image) {
        const domImg = document.querySelector<HTMLImageElement>(
            'button[data-testid="user-widget-link"] img, [data-testid="user-widget-avatar"] img, .main-userWidget-avatar img, figure[data-testid="user-widget-avatar"] img'
        );
        if (domImg?.src) image = domImg.src;
    }

    if (!name) {
        name =
            (Spicetify as any).Username ||
            document.querySelector('[data-testid="user-widget-name"]')?.textContent?.trim() ||
            document.querySelector('.main-userWidget-displayName')?.textContent?.trim() ||
            'Host';
    }

    return { name, image };
};

const trackMetaCache = new Map<string, TrackInfo>();

const getAccessToken = async (): Promise<string | null> => {
    try {
        const state = (Spicetify as any).Platform?.AuthorizationAPI?.getState?.();
        if (state?.token?.accessToken) return state.token.accessToken;
    } catch { }
    try {
        const token = await (Spicetify as any).Platform?.AuthorizationAPI?.getAccessToken?.();
        if (typeof token === 'string') return token;
        if (token?.accessToken) return token.accessToken;
    } catch { }
    try {
        const token = await (Spicetify as any).Platform?.Session?.getAccessToken?.();
        if (typeof token === 'string') return token;
        if (token?.accessToken) return token.accessToken;
    } catch { }
    try {
        const res = await (Spicetify as any).CosmosAsync?.get?.('sp://identity/v1/token');
        if (res?.accessToken) return res.accessToken;
    } catch { }
    return null;
};

const parseSpotifyLocalUri = (uri: string): { title: string; artist: string; duration: number } => {
    try {
        const parts = uri.split(':');
        // Format 1: spotify:local:artist:album:title:duration
        // Format 2: spotify:local:::title:duration
        let artist = 'Local Artist';
        let title = 'Local Track';
        let duration = 0;

        if (parts.length >= 6) {
            artist = decodeURIComponent(parts[2] || '').replace(/\+/g, ' ') || 'Local Artist';
            title = decodeURIComponent(parts[4] || '').replace(/\+/g, ' ') || 'Local Track';
            duration = (parseInt(parts[5], 10) || 0) * 1000;
        } else if (parts.length >= 4) {
            title = decodeURIComponent(parts[2] || '').replace(/\+/g, ' ') || 'Local Track';
            duration = (parseInt(parts[3], 10) || 0) * 1000;
        }
        return { title, artist, duration };
    } catch {
        return { title: 'Local Track', artist: 'Local Artist', duration: 0 };
    }
};

const getTrack = (explicitAddedBy?: { name: string; image: string }): TrackInfo | null => {
    const t = Spicetify.Player.data?.item;
    if (!t) return null;
    const meta = t.metadata || {};
    const res: TrackInfo = {
        title: t.name || meta.title || 'Unknown',
        artist: t.artists?.[0]?.name || meta.artist_name || 'Unknown',
        artUrl: fmtImg(meta.image_xlarge_url || meta.image_large_url || meta.image_url || t.images?.[0]?.url),
        uri: t.uri,
        uid: t.uid,
        addedBy: explicitAddedBy
    };
    if (t.uri?.startsWith('spotify:local:') && (res.title === 'Unknown' || !res.title)) {
        const parsed = parseSpotifyLocalUri(t.uri);
        res.title = parsed.title;
        res.artist = parsed.artist;
    }
    if (res.uri && res.title && res.title !== 'Unknown' && res.title !== 'Added Track') {
        trackMetaCache.set(res.uri, res);
    }
    return res;
};

const extractTrack = (t: any, isManual = false): TrackInfo => {
    if (!t) return { title: '?', artist: '?', artUrl: '', uri: '', uid: '' };
    // If already extracted, return it with isManual preserved
    if (typeof t.title === 'string' && typeof t.artist === 'string' && t.uri) {
        if (t.title !== '?' && t.title !== 'Added Track') {
            trackMetaCache.set(t.uri, t);
        }
        return {
            title: t.title,
            artist: t.artist,
            artUrl: t.artUrl || '',
            uri: t.uri,
            uid: t.uid || '',
            isManual: t.isManual !== undefined ? t.isManual : isManual,
            addedBy: t.addedBy
        };
    }
    const data = t?.contextTrack || t?.track || t || {};
    const meta = data?.metadata || t?.metadata || {};
    let title = data.name || meta.name || meta.title || t.name || t.title || '?';
    let artist = (data.artists?.[0]?.name) || meta.artist_name || meta.album_artist || t.artist_name || t.artist || '?';
    let artUrl = fmtImg(meta.image_xlarge_url || meta.image_large_url || meta.image_url || data.album?.images?.[0]?.url || t.imageUrl || meta.thumbnail_url || t.artUrl);
    const uri = data.uri || t.uri || '';
    const uid = data.uid || t.uid || '';

    if (uri && (title === '?' || artist === '?') && trackMetaCache.has(uri)) {
        const cached = trackMetaCache.get(uri)!;
        if (title === '?' && cached.title && cached.title !== '?') title = cached.title;
        if (artist === '?' && cached.artist && cached.artist !== '?') artist = cached.artist;
        if (!artUrl && cached.artUrl) artUrl = cached.artUrl;
    }

    if (uri.startsWith('spotify:local:') && (title === '?' || title === 'Added Track')) {
        const parsed = parseSpotifyLocalUri(uri);
        title = parsed.title;
        if (artist === '?' || !artist) artist = parsed.artist;
    }

    const res: TrackInfo = { title, artist, artUrl, uri, uid, isManual };
    if (uri && title !== '?' && title !== 'Added Track') {
        trackMetaCache.set(uri, res);
    }
    return res;
};

const getTrackDetails = async (uri: string): Promise<TrackInfo> => {
    if (trackMetaCache.has(uri)) {
        const cached = trackMetaCache.get(uri)!;
        if (cached.title && cached.title !== 'Added Track' && cached.title !== '?') {
            return { ...cached, isManual: true };
        }
    }

    if (uri.startsWith('spotify:local:')) {
        const parsed = parseSpotifyLocalUri(uri);
        const info: TrackInfo = {
            title: parsed.title,
            artist: parsed.artist,
            artUrl: '',
            uri,
            duration: parsed.duration,
            isManual: true
        };
        trackMetaCache.set(uri, info);
        return info;
    }

    const id = uri.replace('spotify:track:', '').split('?')[0];

    // 1. Try Spotify GraphQL decorateContextTracks (Native internal, ultra fast & has full metadata)
    try {
        const def = (Spicetify as any).GraphQL?.Definitions?.decorateContextTracks;
        if (def && (Spicetify as any).GraphQL?.Request) {
            const gqlRes = await (Spicetify as any).GraphQL.Request(def, { uris: [uri] });
            const list = Array.isArray(gqlRes)
                ? gqlRes
                : (gqlRes?.data?.decorateContextTracks || gqlRes?.data?.tracks || gqlRes?.tracks || []);
            const allTracks = list.flatMap((item: any) => item?.tracks || (item?.name ? [item] : []));
            const match = allTracks.find((t: any) => t?.uri === uri);
            if (match && match.name) {
                const artists = match.artists?.items?.map((a: any) => a.profile?.name || a.name).filter(Boolean).join(', ') ||
                    match.artists?.map?.((a: any) => a.name).filter(Boolean).join(', ') ||
                    'Unknown Artist';
                const art = fmtImg(match.albumOfTrack?.coverArt?.sources?.[0]?.url || match.album?.images?.[0]?.url);
                const info: TrackInfo = {
                    title: match.name,
                    artist: artists,
                    artUrl: art,
                    uri,
                    uid: '',
                    isManual: true
                };
                trackMetaCache.set(uri, info);
                return info;
            }
        }
    } catch { }

    // 2. Try Spotify Web API via fetch with Access Token
    try {
        const token = await getAccessToken();
        if (token) {
            const resp = await fetch(`https://api.spotify.com/v1/tracks/${id}`, {
                headers: { Authorization: `Bearer ${token}` }
            });
            if (resp.ok) {
                const data = await resp.json();
                if (data && data.name) {
                    const info: TrackInfo = {
                        title: data.name,
                        artist: data.artists?.map((a: any) => a.name).join(', ') || 'Unknown Artist',
                        artUrl: fmtImg(data.album?.images?.[0]?.url),
                        uri,
                        uid: '',
                        isManual: true
                    };
                    trackMetaCache.set(uri, info);
                    return info;
                }
            }
        }
    } catch { }

    // 3. Try CosmosAsync with Spotify Web API
    try {
        const res = await (Spicetify as any).CosmosAsync?.get(`https://api.spotify.com/v1/tracks/${id}`);
        if (res && res.name) {
            const info: TrackInfo = {
                title: res.name,
                artist: res.artists?.map((a: any) => a.name).join(', ') || 'Unknown Artist',
                artUrl: fmtImg(res.album?.images?.[0]?.url),
                uri,
                uid: '',
                isManual: true
            };
            trackMetaCache.set(uri, info);
            return info;
        }
    } catch { }

    // 4. Try Spotify GraphQL getTrackName & queryTrackArtists
    try {
        const nameDef = (Spicetify as any).GraphQL?.Definitions?.getTrackName;
        if (nameDef && (Spicetify as any).GraphQL?.Request) {
            const nameRes = await (Spicetify as any).GraphQL.Request(nameDef, { uri });
            const trackUnion = nameRes?.data?.trackUnion;
            if (trackUnion && trackUnion.name) {
                let artist = 'Unknown Artist';
                try {
                    const artDef = (Spicetify as any).GraphQL?.Definitions?.queryTrackArtists;
                    if (artDef) {
                        const artRes = await (Spicetify as any).GraphQL.Request(artDef, { trackUri: uri });
                        const artList = artRes?.data?.trackUnion?.artists?.items?.map((a: any) => a.profile?.name).filter(Boolean);
                        if (artList && artList.length > 0) artist = artList.join(', ');
                    }
                } catch { }
                const info: TrackInfo = {
                    title: trackUnion.name,
                    artist,
                    artUrl: '',
                    uri,
                    uid: '',
                    isManual: true
                };
                trackMetaCache.set(uri, info);
                return info;
            }
        }
    } catch { }

    // 5. Try Spotify public oEmbed (Zero auth, 100% reliable fallback)
    try {
        const oembedRes = await fetch(`https://open.spotify.com/oembed?url=https://open.spotify.com/track/${id}`);
        if (oembedRes.ok) {
            const oembed = await oembedRes.json();
            if (oembed && oembed.title) {
                const info: TrackInfo = {
                    title: oembed.title,
                    artist: 'Spotify Track',
                    artUrl: fmtImg(oembed.thumbnail_url),
                    uri,
                    uid: '',
                    isManual: true
                };
                trackMetaCache.set(uri, info);
                return info;
            }
        }
    } catch { }

    // 6. Try PlayerAPI queue search
    try {
        const q = await (Spicetify as any).Platform?.PlayerAPI?.getQueue?.();
        const allTracks = [...(q?.queued || []), ...(q?.nextTracks || []), ...(q?.nextUp || [])];
        const match = allTracks.find((t: any) => (t.uri === uri || t.track?.uri === uri || t.contextTrack?.uri === uri));
        if (match) {
            const extracted = extractTrack(match, true);
            if (extracted.title && extracted.title !== '?' && extracted.title !== 'Added Track') {
                trackMetaCache.set(uri, extracted);
                return extracted;
            }
        }
    } catch { }

    return { title: 'Added Track', artist: '', artUrl: '', uri, uid: '', isManual: true };
};

const getQueue = async (): Promise<TrackInfo[]> => {
    try {
        let tracks: any[] = [];

        // 1. Try Platform API (best for manual queue tracks)
        try {
            const res = await (Spicetify as any).Platform?.PlayerAPI?.getQueue();
            if (res && Array.isArray(res.queued)) {
                tracks = res.queued.map((t: any) => extractTrack(t, true));
            }
        } catch { }

        // 2. Try CosmosAsync queue as fallback for manual queue
        if (!tracks || tracks.length === 0) {
            try {
                const res = await (Spicetify as any).CosmosAsync.get('sp://player/v2/main/queue');
                if (res && Array.isArray(res.queued)) {
                    tracks = res.queued.map((t: any) => extractTrack(t, true));
                }
            } catch { }
        }

        if (!tracks || tracks.length === 0) return [];

        const seenUris = new Set<string>();
        return tracks.filter((t: TrackInfo) => {
            if (!t.uri || seenUris.has(t.uri)) return false;
            if ((t.title === '?' || t.title === 'Added Track') && trackMetaCache.has(t.uri)) {
                const cached = trackMetaCache.get(t.uri)!;
                if (cached.title && cached.title !== '?' && cached.title !== 'Added Track') {
                    t.title = cached.title;
                    t.artist = cached.artist || t.artist;
                    t.artUrl = cached.artUrl || t.artUrl;
                }
            }
            if (t.title === '?' && t.artist === '?') return false;
            seenUris.add(t.uri);
            return true;
        }).slice(0, 40);
    } catch { return []; }
};

// Atomically move a track in Spotify's native queue using Spotify's PlayerAPI.
// Avoids clearing or rewriting the entire queue when a user drags to reorder.
const moveTrackNative = async (movedTrack?: TrackInfo, targetTrack?: TrackInfo, isMovingDown = false): Promise<boolean> => {
    try {
        if (!movedTrack?.uri || !targetTrack?.uri) return false;
        if (movedTrack.isCustom || movedTrack.uri.startsWith('jam:fake:') || targetTrack.isCustom || targetTrack.uri.startsWith('jam:fake:')) {
            return true;
        }
        const playerApi = (Spicetify as any).Platform?.PlayerAPI;
        const originQueue = (Spicetify as any).Player?.origin?._queue;
        const reorderFn = playerApi?.reorderQueue ? playerApi.reorderQueue.bind(playerApi)
            : originQueue?.reorderQueue ? originQueue.reorderQueue.bind(originQueue)
                : null;

        if (reorderFn) {
            const item = { uid: movedTrack.uid || undefined, uri: movedTrack.uri };
            const target = { uid: targetTrack.uid || undefined, uri: targetTrack.uri };
            const position = isMovingDown ? { after: target } : { before: target };
            await reorderFn([item], position);
            return true;
        }
    } catch (e) {
        console.warn('[Spicetify Jam] Native reorderQueue failed, will fall back to rewrite', e);
    }
    return false;
};

// Rewrite Spotify's native manual queue to match `tracks`. Removals are
// per-track: a single batched removeFromQueue rejects wholesale when any entry
// (e.g. a context track that was never in the manual queue) can't be removed,
// and the re-add would then duplicate every track still in the queue.
const rewriteNativeQueue = async (tracks: TrackInfo[]) => {
    const uniqueTracks: TrackInfo[] = [];
    const seen = new Set<string>();
    for (const t of tracks) {
        if (t.uri && !t.isCustom && !t.uri.startsWith('jam:fake:') && !seen.has(t.uri)) {
            seen.add(t.uri);
            uniqueTracks.push(t);
        }
    }
    for (const t of uniqueTracks) {
        if (!t.uri) continue;
        try { await Spicetify.removeFromQueue([{ uri: t.uri, ...(t.uid ? { uid: t.uid } : {}) } as any]); } catch { }
    }
    for (const t of uniqueTracks) {
        if (!t.uri) continue;
        try { await Spicetify.addToQueue([{ uri: t.uri }]); } catch { }
    }
};

const JAM_CUSTOM_QUEUE_KEY = 'jam_custom_tracks_cache';
const saveCustomTracksToStorage = (q: TrackInfo[]) => {
    try {
        const customOnly = q.filter(t => t.isCustom || t.uri?.startsWith('jam:fake:') || t.isLocalAudio || t.uri?.startsWith('jam:local:'));
        localStorage.setItem(JAM_CUSTOM_QUEUE_KEY, JSON.stringify(customOnly));
    } catch (_) {}
};
const loadCustomTracksFromStorage = (): TrackInfo[] => {
    try {
        const raw = localStorage.getItem(JAM_CUSTOM_QUEUE_KEY);
        if (raw) {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) return parsed;
        }
    } catch (_) {}
    return [];
};

const Ctx = createContext<JamState | undefined>(undefined);

export const JamProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
    const [isHost, setIsHost] = useState(false);
    const [jamId, setJamId] = useState('');
    const [members, setMembers] = useState<Member[]>([]);
    const [connected, setConnected] = useState(false);
    const [reconnecting, setReconnecting] = useState(false);
    const [savedSession, setSavedSession] = useState<LastSessionInfo | null>(() => {
        try {
            const raw = localStorage.getItem('jam_saved_session');
            if (raw) {
                const parsed = JSON.parse(raw);
                if (parsed?.jamId && Date.now() - Number(parsed.ts || 0) < 2 * 60 * 60 * 1000) {
                    return { role: parsed.role || 'host', jamId: parsed.jamId, hostName: parsed.hostName };
                }
            }
            const savedLegacy = localStorage.getItem('jam_saved_host_id');
            const tsLegacy = Number(localStorage.getItem('jam_saved_host_ts') || 0);
            if (savedLegacy && Date.now() - tsLegacy < 2 * 60 * 60 * 1000) {
                return { role: 'host', jamId: savedLegacy };
            }
        } catch { }
        return null;
    });
    const savedHostId = savedSession?.role === 'host' ? savedSession.jamId : null;
    const setSavedHostId = (id: string | null) => {
        if (id) {
            setSavedSession({ role: 'host', jamId: id });
        } else {
            setSavedSession(null);
        }
    };
    const [error, setError] = useState<string | null>(null);
    const [nowPlaying, setNowPlaying] = useState<TrackInfo | null>(null);
    const [hostName, setHostName] = useState('Host');
    const [queue, setQueue] = useState<TrackInfo[]>([]);
    const [guestControls, setGuestControls] = useState<boolean>(() => {
        try {
            const stored = localStorage.getItem('jam_guest_controls');
            return stored !== null ? stored === 'true' : true;
        } catch {
            return true;
        }
    });
    const [guestCreateSong, setGuestCreateSong] = useState<boolean>(() => {
        try {
            const stored = localStorage.getItem('jam_guest_create_song');
            return stored !== null ? stored === 'true' : true;
        } catch {
            return true;
        }
    });
    const [localAudioEnabled, setLocalAudioEnabled] = useState<boolean>(() => {
        try {
            const stored = localStorage.getItem('jam_local_audio_enabled');
            return stored !== null ? stored === 'true' : true;
        } catch {
            return true;
        }
    });
    const [isPlaying, setIsPlaying] = useState(false);
    const [progress, setProgress] = useState(0);
    const [duration, setDuration] = useState(0);
    const [ping, setPing] = useState(-1);
    const [updateAvailable, setUpdateAvailable] = useState(false);
    const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
    const [latestChatSender, setLatestChatSender] = useState<{ name: string; image: string } | null>(null);
    const [unreadChatCount, setUnreadChatCount] = useState<number>(0);
    const currentNpAddedBy = useRef<{ name: string; image: string } | null>(null);

    const peerRef = useRef<Peer | null>(null);
    const conns = useRef<Map<string, DataConnection>>(new Map());
    const memberRegistry = useRef<Map<string, { name: string; image: string; version?: string }>>(new Map());
    const cachedUser = useRef<{ name: string; image: string }>({ name: 'Listener', image: '' });
    const userPromise = useRef<Promise<{ name: string; image: string }> | null>(null);
    const refs = useRef({
        isHost: false,
        connected: false,
        reconnecting: false,
        guestControls: (() => {
            try {
                const stored = localStorage.getItem('jam_guest_controls');
                return stored !== null ? stored === 'true' : true;
            } catch {
                return true;
            }
        })(),
        guestCreateSong: (() => {
            try {
                const stored = localStorage.getItem('jam_guest_create_song');
                return stored !== null ? stored === 'true' : true;
            } catch {
                return true;
            }
        })(),
        localAudioEnabled: (() => {
            try {
                const stored = localStorage.getItem('jam_local_audio_enabled');
                return stored !== null ? stored === 'true' : true;
            } catch {
                return true;
            }
        })(),
        jamId: '',
        targetUri: null as string | null,
        ignoreNextSongChange: false,
        ignoreNextOnPP: false,
        isPlaying: false,
        forcingPause: false,
        lastProgress: 0,
        lastDuration: 0,
        remotePlayTs: 0,
        lastSyncRequestTs: 0,
        lastSyncAppliedTs: 0,
        sessionPinged: false,
        // Enhanced sync & micro-drift smoothing
        lastHostProgress: 0,
        lastHostProgressTs: 0,
        ping: 0,
        driftEma: 0,
        consecutiveDriftCount: 0,
    });
    // Tracks who added each URI to the queue (keyed by uri). Populated when the
    // host receives an ADD_Q from a guest; merged into the queue on every refresh.
    const addedByMap = useRef<Map<string, { name: string; image: string }>>(new Map());
    const cmdThrottle = useRef<Map<string, number>>(new Map());
    const lastHostMsg = useRef(0);
    const reconnectAttempt = useRef(0);
    const reconnectTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
    const songDebounce = useRef<ReturnType<typeof setTimeout> | null>(null);
    const seekTimers = useRef<ReturnType<typeof setTimeout>[]>([]);
    const ctxMenuItem = useRef<any>(null);
    const pendingQueueRestore = useRef<TrackInfo[]>([]);
    const pendingQueueRestoreTs = useRef<number>(0);
    const queueRef = useRef<TrackInfo[]>([]);
    // Timestamp of the last manual queue reorder — refreshQueue skips Spotify fetch
    // for 15 s after a drag-drop so the reordered queue is not immediately overwritten.
    const queueUserOrdered = useRef<number>(0);
    // Debounce timer for syncing reordered queue back to Spotify's native queue
    const reorderDebounce = useRef<ReturnType<typeof setTimeout> | null>(null);
    // URIs removed from the Jam queue that can't be removed natively (context
    // tracks) — filtered out of refreshes and skipped if they start playing
    const removedUris = useRef<Set<string>>(new Set());
    const recentlyAddedUris = useRef<Map<string, number>>(new Map());
    // Stable ref to the latest onData — lets setupConn bind a single
    // permanent handler that always delegates to the current closure,
    // avoiding stale captures on existing WebRTC data connections.
    const onDataRef = useRef<((d: any, conn: DataConnection) => void) | null>(null);
    // Stable ref to the latest addToQueue — used by the ContextMenu item so
    // it doesn't need to be re-registered every time addToQueue changes.
    const addToQueueRef = useRef<((uris: string | string[], sender?: { name: string; image: string }, preloadedMeta?: TrackInfo) => void) | null>(null);
    const triggerGuestReconnectRef = useRef<((hostId: string) => void) | null>(null);
    const activeGuestConn = useRef<DataConnection | null>(null);
    const pendingGuestConn = useRef<DataConnection | null>(null);
    const activeLocalTrack = useRef<TrackInfo | null>(null);
    const isPlayingLocalRef = useRef<boolean>(false);
    const incomingFiles = useRef<Map<string, {
        title: string;
        artist: string;
        duration: number;
        mimeType: string;
        totalChunks: number;
        receivedChunks: (ArrayBuffer | null)[];
        count: number;
    }>>(new Map());
    const playNextInJamQueueRef = useRef<(() => void) | null>(null);

    useEffect(() => { queueRef.current = queue; }, [queue]);

    useEffect(() => { refs.current.isHost = isHost; }, [isHost]);
    useEffect(() => { refs.current.connected = connected; }, [connected]);
    useEffect(() => { refs.current.reconnecting = reconnecting; }, [reconnecting]);

    // Pre-fetch the real Spotify user as soon as the provider mounts
    useEffect(() => {
        localAudio.onTrackEnded = () => {
            if (refs.current.isHost) {
                playNextInJamQueueRef.current?.();
            }
        };
        localAudio.onStateChange = (playing) => {
            isPlayingLocalRef.current = playing;
            setIsPlaying(playing);
        };

        userPromise.current = fetchUserAsync();
        userPromise.current.then(u => { cachedUser.current = u; });

        const onUpdateReady = () => setUpdateAvailable(true);
        window.addEventListener('jam:update-available', onUpdateReady);

        // Immediately reveal Update button if background updater already cached a newer build
        try {
            const cachedVer = localStorage.getItem('spicetify_jam_hot_ver');
            const cachedPatch = parseInt(localStorage.getItem('spicetify_jam_hot_patch') || '0', 10);
            if (cachedVer && compareVersions(cachedVer, cachedPatch, CURRENT_JAM_VERSION, CURRENT_PATCH) > 0) {
                setUpdateAvailable(true);
            }
        } catch { }

        const checkUpdate = async () => {
            try {
                const autoUpdated = await checkForAutoUpdate((newVer) => {
                    setUpdateAvailable(true);
                });
                if (autoUpdated) {
                    setUpdateAvailable(true);
                } else {
                    const res = await fetch('https://raw.githubusercontent.com/xN1D3/spicetify-jam/main/manifest.json?t=' + Date.now());
                    const data = await res.json();
                    if (data?.version) {
                        const isRemoteNewer = compareVersions(data.version, data.patch ?? 0, CURRENT_JAM_VERSION, CURRENT_PATCH) > 0;
                        if (isRemoteNewer) {
                            setUpdateAvailable(true);
                            console.log(`[Spicetify Jam] Update available: ${data.version}${data.patch ? ' (hotfix ' + data.patch + ')' : ''}`);
                        }
                    }
                }
            } catch (e) {
                console.warn('[Spicetify Jam] Failed to check for updates');
            }
        };
        checkUpdate();
        const cleanup = () => {
            window.removeEventListener('jam:update-available', onUpdateReady);
            if (peerRef.current && !peerRef.current.destroyed) {
                try { peerRef.current.destroy(); } catch { }
            }
        };
        window.addEventListener('beforeunload', cleanup);
        window.addEventListener('unload', cleanup);
        return () => {
            window.removeEventListener('beforeunload', cleanup);
            window.removeEventListener('unload', cleanup);
            cleanup();
        };
    }, []);
    useEffect(() => { refs.current.guestControls = guestControls; }, [guestControls]);
    useEffect(() => { refs.current.guestCreateSong = guestCreateSong; }, [guestCreateSong]);
    useEffect(() => { refs.current.localAudioEnabled = localAudioEnabled; }, [localAudioEnabled]);
    useEffect(() => { refs.current.jamId = jamId; }, [jamId]);
    useEffect(() => { refs.current.isPlaying = isPlaying; }, [isPlaying]);

    const broadcast = useCallback((d: any) => conns.current.forEach(c => c.open && c.send(d)), []);
    const hostConn = useCallback(() => activeGuestConn.current || conns.current.get(refs.current.jamId) || Array.from(conns.current.values())[0], []);

    const markChatRead = useCallback(() => {
        setUnreadChatCount(0);
        const me = cachedUser.current?.name || 'Friend';
        if (refs.current.isHost) {
            broadcast({ type: 'CHAT_READ', reader: me });
        } else {
            const c = hostConn();
            if (c?.open) {
                c.send({ type: 'CHAT_READ', reader: me });
            }
        }
    }, [broadcast, hostConn]);

    const buildMembers = useCallback((): Member[] => {
        const me = cachedUser.current;
        const result: Member[] = [];
        if (refs.current.isHost) {
            result.push({
                id: 'host',
                name: me.name || 'Host',
                image: me.image || '',
                isHost: true,
                status: 'active',
                version: CURRENT_JAM_VERSION
            });
            const seenIds = new Set<string>();
            memberRegistry.current.forEach((m, pid) => {
                const conn = conns.current.get(pid);
                if (!conn) return;
                if (seenIds.has(pid)) return;
                seenIds.add(pid);
                const isConnOpen = conn.open === true;
                result.push({
                    id: pid,
                    name: m?.name || 'Listener',
                    image: m?.image || '',
                    status: isConnOpen ? 'active' : 'reconnecting',
                    version: m?.version
                });
            });
        }
        return result;
    }, []);

    useEffect(() => {
        let tickCounter = 0;
        let pingCounter = 0;
        let signalingPingCounter = 0;
        let signalingReconnectCounter = 0;
        const id = setInterval(() => {
            const now = Date.now();
            if (activeLocalTrack.current) {
                const status = localAudio.getStatus();
                setProgress(status.currentMs);
                if (status.durationMs > 0) {
                    setDuration(status.durationMs);
                    if (activeLocalTrack.current.duration !== status.durationMs) {
                        activeLocalTrack.current.duration = status.durationMs;
                        setNowPlaying(prev => prev ? { ...prev, duration: status.durationMs } : prev);
                    }
                }
                setIsPlaying(status.isPlaying);
                localAudio.syncVolume();

                if (refs.current.isHost && conns.current.size > 0) {
                    tickCounter++;
                    if (status.isPlaying) {
                        if (tickCounter >= 6) {
                            tickCounter = 0;
                            broadcast({ type: 'SYNC_TICK_LOCAL', pos: status.currentMs, ts: now });
                        }
                    } else {
                        if (tickCounter >= 7) {
                            tickCounter = 0;
                            broadcast({ type: 'HEARTBEAT' });
                        }
                    }
                }
                return;
            }

            if (refs.current.isHost) {
                try {
                    const currentPlaying = Spicetify.Player.isPlaying();
                    const currentPos = Spicetify.Player.getProgress();
                    const currentDur = Spicetify.Player.getDuration();

                    setIsPlaying(currentPlaying);
                    setProgress(currentPos);
                    setDuration(currentDur);

                    // 1. Instant native scrubber seek detection on host
                    if (currentPlaying && refs.current.lastHostProgressTs > 0) {
                        const elapsed = now - refs.current.lastHostProgressTs;
                        const expectedPos = refs.current.lastHostProgress + elapsed;
                        const diff = Math.abs(currentPos - expectedPos);
                        // If progress jumped by > 1200ms unexpectedly, host dragged native seekbar
                        if (diff > 1200) {
                            broadcast({ type: 'SEEK', pos: currentPos, ts: now });
                        }
                    }
                    refs.current.lastHostProgress = currentPos;
                    refs.current.lastHostProgressTs = now;

                    // 2. Periodic micro-sync heartbeat while playing OR keepalive heartbeat when paused
                    if (conns.current.size > 0) {
                        tickCounter++;
                        if (currentPlaying) {
                            if (tickCounter >= 6) { // 6 * 400ms = 2400ms
                                tickCounter = 0;
                                broadcast({ type: 'SYNC_TICK', pos: currentPos, ts: now });
                            }
                        } else {
                            if (tickCounter >= 7) { // 7 * 400ms = 2800ms
                                tickCounter = 0;
                                broadcast({ type: 'HEARTBEAT' });
                            }
                        }
                    } else {
                        tickCounter = 0;
                    }

                    // 3. Signaling Keep-Alive: ensure Host stays registered on PeerServer so new guests can always join
                    if (peerRef.current && !peerRef.current.destroyed) {
                        if (peerRef.current.disconnected) {
                            signalingReconnectCounter++;
                            if (signalingReconnectCounter >= 5) { // retry reconnect every 2s
                                signalingReconnectCounter = 0;
                                try { peerRef.current.reconnect(); } catch { }
                            }
                        } else {
                            signalingReconnectCounter = 0;
                        }
                    }
                } catch { }
            } else if (refs.current.connected) {
                // Update progress/duration from local player for seek bar
                try {
                    const p = Spicetify.Player.getProgress();
                    const d = Spicetify.Player.getDuration();
                    setProgress(p);
                    setDuration(d);
                    // Remember where we were — songchange uses this to tell a
                    // deliberate track change from a natural end-of-track advance
                    refs.current.lastProgress = p;
                    refs.current.lastDuration = d;
                } catch { }

                // Send high-frequency PING every ~2s (5 * 400ms) for accurate latency compensation
                pingCounter++;
                if (pingCounter >= 5) {
                    pingCounter = 0;
                    const c = hostConn();
                    if (c?.open) c.send({ type: 'PING', ts: now, version: CURRENT_JAM_VERSION });
                }

                if (lastHostMsg.current > 0 && now - lastHostMsg.current > 15000) {
                    if (refs.current.jamId && !refs.current.isHost && !refs.current.reconnecting) {
                        lastHostMsg.current = 0;
                        triggerGuestReconnectRef.current?.(refs.current.jamId);
                    }
                }
                try {
                    const localPlaying = Spicetify.Player.isPlaying();
                    if (
                        localPlaying !== refs.current.isPlaying &&
                        !refs.current.isHost &&
                        now - refs.current.remotePlayTs > 2500 &&
                        now - refs.current.lastSyncRequestTs > 2500
                    ) {
                        refs.current.lastSyncRequestTs = now;
                        const c = hostConn(); if (c?.open) c.send({ type: 'SYNC' });
                    }
                } catch { }
            }
        }, 400);
        return () => clearInterval(id);
    }, [hostConn, broadcast]);

    // UI Feedback for bottom button - Removed manual DOM manipulation
    // The button state is now handled in app.tsx via playbarBtn.active
    useEffect(() => {
        // We could send a custom event or use a global to sync this if needed, 
        // but the playbarBtn.active usually suffices for "open" state.
        // For "connected" state, we'll use the Spicetify notification system.
        if (connected) {
            Spicetify.showNotification('Jam Connected');
        }
    }, [connected]);

    const refreshQueue = useCallback(async () => {
        if (!refs.current.isHost) return;
        // Don't overwrite a manually reordered queue for 15 seconds
        if (Date.now() - queueUserOrdered.current < 15000) return;
        // A playUri transition is mid-flight; expire after 2.5s so it never freezes the queue
        if (pendingQueueRestore.current.length > 0) {
            if (Date.now() - pendingQueueRestoreTs.current < 2500) return;
            pendingQueueRestore.current = [];
        }

        const curPlayingUri = Spicetify.Player.data?.item?.uri;
        const rawSpotifyQueue = await getQueue();
        const spotifyQueue = rawSpotifyQueue.filter(t => !removedUris.current.has(t.uri!) && t.uri !== curPlayingUri);
        const currentQueue = queueRef.current;

        const hostUser = {
            name: cachedUser.current.name || 'Host',
            image: cachedUser.current.image || ''
        };

        const spotifyMap = new Map<string, TrackInfo>();
        spotifyQueue.forEach(t => {
            if (t.uri) {
                let by = addedByMap.current.get(t.uri);
                if (!by && t.isManual && (hostUser.name || hostUser.image)) {
                    by = hostUser;
                    addedByMap.current.set(t.uri, hostUser);
                }
                spotifyMap.set(t.uri, by ? { ...t, addedBy: by } : t);
            }
        });

        const mergedQueue: TrackInfo[] = [];
        const seenSpotifyUris = new Set<string>();
        const now = Date.now();

        // 1. Preserve or restore persisted fake/custom tracks from localStorage
        const existingCustom = currentQueue.filter(t => t.isCustom || t.uri?.startsWith('jam:fake:') || t.isLocalAudio || t.uri?.startsWith('jam:local:'));
        const sourceCustom = existingCustom.length > 0 ? existingCustom : loadCustomTracksFromStorage();
        sourceCustom.forEach(t => {
            mergedQueue.push(t);
        });

        currentQueue.forEach(t => {
            if (t.isCustom || t.uri?.startsWith('jam:fake:') || t.isLocalAudio || t.uri?.startsWith('jam:local:')) {
                // Already added above
            } else if (t.uri === curPlayingUri) {
                // If it is playing right now in Now Playing, do not keep in queue
                seenSpotifyUris.add(t.uri);
            } else if (t.uri && spotifyMap.has(t.uri)) {
                const sTrack = spotifyMap.get(t.uri)!;
                if ((!sTrack.title || sTrack.title === '?' || sTrack.title === 'Added Track') && t.title && t.title !== 'Added Track' && t.title !== '?') {
                    mergedQueue.push({ ...sTrack, title: t.title, artist: t.artist || sTrack.artist, artUrl: t.artUrl || sTrack.artUrl });
                } else {
                    mergedQueue.push(sTrack);
                }
                seenSpotifyUris.add(t.uri);
            } else if (t.uri && (now - (recentlyAddedUris.current.get(t.uri) || 0) < 6000)) {
                // Keep recently added track during optimistic window while Spotify processes it
                if ((!t.title || t.title === 'Added Track' || t.title === '?') && trackMetaCache.has(t.uri)) {
                    const cached = trackMetaCache.get(t.uri)!;
                    mergedQueue.push({ ...t, title: cached.title, artist: cached.artist || t.artist, artUrl: cached.artUrl || t.artUrl });
                } else {
                    mergedQueue.push(t);
                }
                seenSpotifyUris.add(t.uri);
            }
            // If it's not in spotifyMap, not recently added, and not custom, it has finished or been deleted
        });

        spotifyQueue.forEach(t => {
            if (t.uri && t.uri !== curPlayingUri && !seenSpotifyUris.has(t.uri)) {
                mergedQueue.push(spotifyMap.get(t.uri) || t);
            }
        });

        const isDiff = JSON.stringify(mergedQueue.map(t => `${t.uri}|${t.title}|${t.artist}|${t.artUrl}`)) !==
            JSON.stringify(currentQueue.map(t => `${t.uri}|${t.title}|${t.artist}|${t.artUrl}`));
        if (isDiff) {
            queueRef.current = mergedQueue;
            setQueue(mergedQueue);
            saveCustomTracksToStorage(mergedQueue);
            broadcast({ type: 'Q', queue: mergedQueue });
        }

        const placeholders = mergedQueue.filter(t => !t.isCustom && !t.uri?.startsWith('jam:fake:') && !t.isLocalAudio && !t.uri?.startsWith('jam:local:') && (!t.title || t.title === 'Added Track' || t.title === '?'));
        if (placeholders.length > 0) {
            Promise.all(placeholders.map(p => getTrackDetails(p.uri))).then(resolved => {
                let changed = false;
                const updated = queueRef.current.map(item => {
                    const found = resolved.find(r => r.uri === item.uri);
                    if (found && found.title && found.title !== 'Added Track' && found.title !== '?') {
                        changed = true;
                        return { ...item, title: found.title, artist: found.artist || item.artist, artUrl: found.artUrl || item.artUrl };
                    }
                    return item;
                });
                if (changed) {
                    queueRef.current = updated;
                    setQueue(updated);
                    broadcast({ type: 'Q', queue: updated });
                }
            }).catch(() => { });
        }
    }, [broadcast]);

    const addToQueue = useCallback(async (uris: string | string[], sender?: { name: string; image: string }, preloadedMeta?: TrackInfo) => {
        const uriArray = Array.isArray(uris) ? uris : [uris];
        if (refs.current.isHost) {
            try {
                if (!cachedUser.current.name || cachedUser.current.name === 'Listener') {
                    cachedUser.current = await fetchUserAsync();
                }
                const hostUser = {
                    name: cachedUser.current.name || 'Host',
                    image: cachedUser.current.image || ''
                };
                const userToAssign = sender || hostUser;
                uriArray.forEach(u => {
                    removedUris.current.delete(u);
                    addedByMap.current.set(u, userToAssign);
                    recentlyAddedUris.current.set(u, Date.now());
                });
                await Spicetify.addToQueue(uriArray.map(uri => ({ uri })));
                Spicetify.showNotification(uriArray.length > 1 ? `Added ${uriArray.length} tracks!` : 'Added!');

                // Optimistically fetch track metadata and insert into queue immediately
                try {
                    const fetchedTracks: TrackInfo[] = [];
                    for (const u of uriArray) {
                        let meta: TrackInfo;
                        if (preloadedMeta && preloadedMeta.uri === u && preloadedMeta.title && preloadedMeta.title !== 'Added Track') {
                            meta = preloadedMeta;
                            trackMetaCache.set(u, meta);
                        } else {
                            meta = await getTrackDetails(u);
                        }
                        fetchedTracks.push({ ...meta, addedBy: userToAssign });
                    }
                    const updated = [...queueRef.current, ...fetchedTracks];
                    queueRef.current = updated;
                    setQueue(updated);
                    broadcast({ type: 'Q', queue: updated });
                } catch { }

                pendingQueueRestore.current = [];
                queueUserOrdered.current = 0;
                setTimeout(refreshQueue, 600);
                setTimeout(refreshQueue, 1500);
            } catch {
                Spicetify.showNotification('Failed to add to queue', true);
            }
        } else {
            const c = hostConn();
            if (c?.open) {
                if (!cachedUser.current.name || cachedUser.current.name === 'Listener') {
                    cachedUser.current = await fetchUserAsync();
                }
                uriArray.forEach(async uri => {
                    let trackInfo: TrackInfo | undefined = undefined;
                    try {
                        const meta = await getTrackDetails(uri);
                        if (meta && meta.title && meta.title !== 'Added Track') trackInfo = meta;
                    } catch { }
                    c.send({
                        type: 'ADD_Q',
                        uri,
                        trackInfo,
                        addedBy: { name: cachedUser.current.name, image: cachedUser.current.image }
                    });
                });
                Spicetify.showNotification(uriArray.length > 1 ? `Requested ${uriArray.length} tracks!` : 'Requested!');
            } else {
                Spicetify.showNotification('Not connected to host — try rejoining the Jam', true);
            }
        }
    }, [refreshQueue, hostConn]);
    addToQueueRef.current = addToQueue;

    const removeFromQueue = useCallback(async (uri: string, uid?: string) => {
        if (refs.current.isHost) {
            removedUris.current.add(uri);
            addedByMap.current.delete(uri); // clear attribution when removed
            const newQueue = queueRef.current.filter(t => t.uri !== uri);
            queueRef.current = newQueue;
            setQueue(newQueue);
            saveCustomTracksToStorage(newQueue);
            broadcast({ type: 'Q', queue: newQueue });
            if (!uri.startsWith('jam:fake:') && !uri.startsWith('jam:local:')) {
                try {
                    const qRes = await (Spicetify as any).Platform?.PlayerAPI?.getQueue?.();
                    const matched = (qRes?.queued || []).filter((q: any) =>
                        q.uri === uri || q.track?.uri === uri || q.contextTrack?.uri === uri
                    );
                    if (matched.length > 0) {
                        const payload = matched.map((m: any) => ({
                            uri: m.uri || uri,
                            ...(m.uid ? { uid: m.uid } : (uid ? { uid } : {}))
                        }));
                        await Spicetify.removeFromQueue(payload as any);
                        if ((Spicetify as any).Platform?.PlayerAPI?.removeFromQueue) {
                            try { await (Spicetify as any).Platform.PlayerAPI.removeFromQueue(payload); } catch { }
                        }
                    } else {
                        const payload = uid ? [{ uri, uid }] : [{ uri }];
                        await Spicetify.removeFromQueue(payload as any);
                        if ((Spicetify as any).Platform?.PlayerAPI?.removeFromQueue) {
                            try { await (Spicetify as any).Platform.PlayerAPI.removeFromQueue(payload); } catch { }
                        }
                    }
                } catch {
                    try { await Spicetify.removeFromQueue([{ uri }] as any); } catch { }
                }
            }
            queueUserOrdered.current = 0;
            setTimeout(refreshQueue, 500);
        } else {
            const c = hostConn();
            if (c?.open) c.send({ type: 'RM_Q', uri, uid });
        }
    }, [refreshQueue, hostConn, broadcast]);

    const addCustomTrack = useCallback((title: string, customArtist?: string) => {
        if (!refs.current.isHost && !refs.current.guestCreateSong) {
            Spicetify.showNotification('Create Song is disabled by Host', true);
            return;
        }

        const trimmedTitle = title.trim();
        if (!trimmedTitle) return;

        const sender = {
            name: cachedUser.current.name || (refs.current.isHost ? 'Host' : 'Guest'),
            image: cachedUser.current.image || ''
        };

        const fakeTrack: TrackInfo = {
            title: trimmedTitle,
            artist: customArtist?.trim() || '',
            artUrl: '',
            uri: `jam:fake:${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
            isManual: true,
            isCustom: true,
            addedBy: sender
        };

        if (refs.current.isHost) {
            const updated = [...queueRef.current, fakeTrack];
            queueRef.current = updated;
            setQueue(updated);
            saveCustomTracksToStorage(updated);
            broadcast({ type: 'Q', queue: updated });
            queueUserOrdered.current = Date.now();
            Spicetify.showNotification(`💬 Added "${trimmedTitle}" to Queue`);
        } else {
            const c = hostConn();
            if (c?.open) {
                // Optimistic Add on Guest side for instant UI response
                const optimisticQueue = [...queueRef.current, fakeTrack];
                queueRef.current = optimisticQueue;
                setQueue(optimisticQueue);
                queueUserOrdered.current = Date.now();

                c.send({
                    type: 'ADD_CUSTOM_Q',
                    track: fakeTrack
                });
                Spicetify.showNotification(`💬 Added "${trimmedTitle}" to Queue`);
            } else {
                Spicetify.showNotification('Not connected to Host', true);
            }
        }
    }, [broadcast, hostConn]);

    const sendChatMessage = useCallback((text: string) => {
        const trimmed = text.trim();
        if (!trimmed) return;
        const me = cachedUser.current;
        const msg: ChatMessage = {
            id: 'msg-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
            text: trimmed,
            sender: {
                name: me.name || (refs.current.isHost ? 'Host' : 'Guest'),
                image: me.image || '',
                isHost: refs.current.isHost
            },
            ts: Date.now(),
            isOutgoing: true
        };

        setChatMessages(prev => [...prev, msg]);

        if (refs.current.isHost) {
            broadcast({ type: 'CHAT', message: msg });
        } else {
            const c = hostConn();
            if (c?.open) {
                c.send({ type: 'CHAT', message: msg });
            }
        }
    }, [broadcast, hostConn]);

    const sendLocalFileToPeer = useCallback(async (conn: DataConnection, localId: string) => {
        try {
            const buffer = await localAudio.getFileBuffer(localId);
            if (!buffer || !conn.open) return;
            const record = localAudio.getFileRecord(localId);
            const CHUNK_SIZE = 48 * 1024;
            const totalChunks = Math.ceil(buffer.byteLength / CHUNK_SIZE);

            conn.send({
                type: 'FILE_START',
                localId,
                title: record?.title || 'Unknown',
                artist: record?.artist || 'Local Audio',
                duration: record?.durationMs || 0,
                mimeType: record?.mimeType || 'audio/mpeg',
                totalChunks
            });

            for (let i = 0; i < totalChunks; i++) {
                const chunkSlice = buffer.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
                conn.send({
                    type: 'FILE_CHUNK',
                    localId,
                    chunkIndex: i,
                    data: chunkSlice
                });
            }
        } catch (e) {
            console.error('[Jam Local Audio] Error sending file to peer:', e);
        }
    }, []);

    const addLocalFileTrack = useCallback(async (file: File): Promise<boolean> => {
        if (!refs.current.isHost && !refs.current.guestCreateSong) {
            Spicetify.showNotification('Adding songs is disabled by Host', true);
            return false;
        }

        const check = canPlayAudioFile(file.name, file.type);
        if (!check.supported) {
            Spicetify.showNotification(`⚠️ Spotify (CEF) ไม่รองรับ Codec ของไฟล์นี้ (${check.reason || 'กรุณาใช้ .mp3, .flac หรือ .wav'})`, true);
            return false;
        }

        try {
            const record = await localAudio.registerLocalFile(file);
            const sender = {
                name: cachedUser.current.name || (refs.current.isHost ? 'Host' : 'Guest'),
                image: cachedUser.current.image || ''
            };

            const localTrack: TrackInfo = {
                title: record.title,
                artist: record.artist,
                artUrl: '',
                uri: record.localId,
                localId: record.localId,
                duration: record.durationMs,
                isManual: true,
                isCustom: false,
                isLocalAudio: true,
                addedBy: sender
            };

            if (refs.current.isHost) {
                const updated = [...queueRef.current, localTrack];
                queueRef.current = updated;
                setQueue(updated);
                broadcast({ type: 'Q', queue: updated });
                queueUserOrdered.current = Date.now();
                Spicetify.showNotification(`📁 Added "${record.title}" to Queue`);

                // Send file data to connected peers
                conns.current.forEach(c => {
                    if (c.open) sendLocalFileToPeer(c, record.localId);
                });
            } else {
                const c = hostConn();
                if (c?.open) {
                    c.send({
                        type: 'ADD_LOCAL_FILE_Q',
                        track: localTrack
                    });
                    sendLocalFileToPeer(c, record.localId);
                    Spicetify.showNotification(`📁 Sent "${record.title}" to Host Queue`);
                } else {
                    Spicetify.showNotification('Not connected to Host', true);
                    return false;
                }
            }
            return true;
        } catch (e) {
            console.error('[Jam Local Audio] Error adding file:', e);
            Spicetify.showNotification('Error reading local audio file', true);
            return false;
        }
    }, [broadcast, hostConn, sendLocalFileToPeer]);

    const moveInQueue = useCallback((from: number, to: number) => {
        if (!refs.current.isHost) {
            // Guest: optimistic local visual update, then ask host to do the real move
            const reordered = [...queueRef.current];
            const [moved] = reordered.splice(from, 1);
            reordered.splice(to, 0, moved);
            setQueue(reordered);
            const c = hostConn();
            if (c?.open) c.send({ type: 'MOVE_Q', from, to });
            return;
        }

        // Host: instant visual + broadcast + native atomic Spotify queue reorder
        const prevQueue = queueRef.current;
        const movedTrack = prevQueue[from];
        const targetTrack = prevQueue[to];

        queueUserOrdered.current = Date.now();
        const reordered = [...prevQueue];
        const [moved] = reordered.splice(from, 1);
        reordered.splice(to, 0, moved);
        setQueue(reordered);
        broadcast({ type: 'Q', queue: reordered });

        if (reorderDebounce.current) clearTimeout(reorderDebounce.current);
        reorderDebounce.current = setTimeout(async () => {
            // Attempt fast atomic move without recreating queue
            const ok = await moveTrackNative(movedTrack, targetTrack, from < to);
            if (!ok) {
                // Fallback to rewrite if native reorderQueue is unsupported or fails
                await rewriteNativeQueue([...queueRef.current]);
            }
            queueUserOrdered.current = Date.now();
        }, 150);
    }, [broadcast, hostConn]);

    const playLocalAudioTrack = useCallback((track: TrackInfo, startMs: number = 0) => {
        if (!track.localId) return;

        try {
            Spicetify.Player.pause();
        } catch { }

        activeLocalTrack.current = track;
        isPlayingLocalRef.current = true;
        setNowPlaying(track);
        setIsPlaying(true);
        setProgress(startMs);

        localAudio.play(track.localId, startMs);

        if (refs.current.isHost) {
            broadcast({
                type: 'PLAY_LOCAL',
                track,
                localId: track.localId,
                pos: startMs,
                ts: Date.now()
            });

            // Ensure peers have the file
            conns.current.forEach(c => {
                if (c.open && !localAudio.hasLocalFile(track.localId!)) {
                    sendLocalFileToPeer(c, track.localId!);
                }
            });

            const newQueue = queueRef.current.filter(t => t.uri !== track.uri);
            queueRef.current = newQueue;
            setQueue(newQueue);
            broadcast({ type: 'Q', queue: newQueue });
            queueUserOrdered.current = Date.now();
        }
    }, [broadcast, sendLocalFileToPeer]);

    const jumpToTrack = useCallback((uri: string) => {
        if (uri.startsWith('jam:fake:')) {
            const fake = queueRef.current.find(t => t.uri === uri);
            Spicetify.showNotification(`💬 "${fake?.title || 'Fake Song'}" is a text message, not an audio track`);
            return;
        }

        if (uri.startsWith('jam:local:')) {
            const localTrack = queueRef.current.find(t => t.uri === uri);
            if (localTrack) {
                if (refs.current.isHost) {
                    playLocalAudioTrack(localTrack, 0);
                } else if (refs.current.guestControls) {
                    const c = hostConn();
                    if (c?.open) c.send({ type: 'CMD', a: 'play_local', uri });
                }
            }
            return;
        }

        if (activeLocalTrack.current) {
            localAudio.stop();
            activeLocalTrack.current = null;
            isPlayingLocalRef.current = false;
            broadcast({ type: 'STOP_LOCAL' });
        }

        if (refs.current.isHost) {
            refs.current.targetUri = uri;
            const newQueue = queueRef.current.filter(t => t.uri !== uri);
            queueRef.current = newQueue;
            pendingQueueRestore.current = newQueue;
            pendingQueueRestoreTs.current = Date.now();
            setQueue(newQueue);
            broadcast({ type: 'Q', queue: newQueue });
            queueUserOrdered.current = Date.now();
            Spicetify.Player.playUri(uri);
        }
        else if (refs.current.guestControls) {
            const c = hostConn();
            if (c?.open) c.send({ type: 'CMD', a: 'playuri', uri });
        }
    }, [hostConn, broadcast, playLocalAudioTrack]);

    const seekTo = useCallback((ms: number) => {
        if (activeLocalTrack.current) {
            if (refs.current.isHost) {
                localAudio.seekTo(ms);
                setProgress(ms);
                broadcast({ type: 'SEEK_LOCAL', pos: ms, ts: Date.now() });
            } else if (refs.current.guestControls) {
                const c = hostConn();
                if (c?.open) c.send({ type: 'CMD', a: 'seek_local', pos: ms });
            }
            return;
        }

        if (refs.current.isHost) {
            Spicetify.Player.seek(ms);
            broadcast({ type: 'SEEK', pos: ms, ts: Date.now() });
        }
        else if (refs.current.guestControls) {
            const c = hostConn();
            if (c?.open) c.send({ type: 'CMD', a: 'seek', pos: ms });
        }
    }, [broadcast, hostConn]);

    const toggleGuestControls = () => {
        if (!isHost) return;
        const v = !guestControls;
        setGuestControls(v);
        refs.current.guestControls = v;
        try { localStorage.setItem('jam_guest_controls', String(v)); } catch {}
        broadcast({ type: 'GCTRL', on: v });
    };

    const toggleGuestCreateSong = () => {
        if (!isHost) return;
        const v = !guestCreateSong;
        setGuestCreateSong(v);
        refs.current.guestCreateSong = v;
        try { localStorage.setItem('jam_guest_create_song', String(v)); } catch {}
        broadcast({ type: 'GCREATE', on: v });
    };

    const toggleLocalAudio = () => {
        if (!isHost) return;
        const v = !localAudioEnabled;
        setLocalAudioEnabled(v);
        refs.current.localAudioEnabled = v;
        try { localStorage.setItem('jam_local_audio_enabled', String(v)); } catch {}
        broadcast({ type: 'GLOCAL', on: v });
    };

    const play = () => {
        if (activeLocalTrack.current) {
            if (refs.current.isHost) {
                localAudio.resume();
                setIsPlaying(true);
                broadcast({ type: 'PS_LOCAL', playing: true, pos: localAudio.getStatus().currentMs, ts: Date.now() });
            } else if (refs.current.guestControls) {
                const c = hostConn();
                if (c?.open) c.send({ type: 'CMD', a: 'play_local_toggle', playing: true });
            }
            return;
        }

        if (refs.current.isHost) {
            Spicetify.Player.play();
        } else if (refs.current.guestControls) {
            const c = hostConn();
            if (c?.open) c.send({ type: 'CMD', a: 'play' });
        }
    };

    const pause = () => {
        if (activeLocalTrack.current) {
            if (refs.current.isHost) {
                localAudio.pause();
                setIsPlaying(false);
                broadcast({ type: 'PS_LOCAL', playing: false, pos: localAudio.getStatus().currentMs, ts: Date.now() });
            } else if (refs.current.guestControls) {
                const c = hostConn();
                if (c?.open) c.send({ type: 'CMD', a: 'play_local_toggle', playing: false });
            }
            return;
        }

        if (refs.current.isHost) {
            Spicetify.Player.pause();
        } else if (refs.current.guestControls) {
            const c = hostConn();
            if (c?.open) c.send({ type: 'CMD', a: 'pause' });
        }
    };

    // Stable callback — used by host next() AND guest CMD:next on host side
    const playNextInJamQueue = useCallback(() => {
        if (queueRef.current.length > 0) {
            // Find next real audio track to play
            const nextTrackIdx = queueRef.current.findIndex(t => !t.isCustom && !t.uri?.startsWith('jam:fake:'));
            if (nextTrackIdx < 0) {
                if (activeLocalTrack.current) {
                    localAudio.stop();
                    activeLocalTrack.current = null;
                    isPlayingLocalRef.current = false;
                    broadcast({ type: 'STOP_LOCAL' });
                }
                Spicetify.Player.next();
                return;
            }

            const nextTrack = queueRef.current[nextTrackIdx];

            // If next track is Local Audio!
            if (nextTrack.isLocalAudio || nextTrack.uri?.startsWith('jam:local:')) {
                playLocalAudioTrack(nextTrack, 0);
                return;
            }

            // Next track is Spotify!
            if (activeLocalTrack.current) {
                localAudio.stop();
                activeLocalTrack.current = null;
                isPlayingLocalRef.current = false;
                broadcast({ type: 'STOP_LOCAL' });
            }

            refs.current.targetUri = nextTrack.uri!;
            const newQueue = queueRef.current.filter((_, i) => i !== nextTrackIdx);
            queueRef.current = newQueue;
            setQueue(newQueue);
            broadcast({ type: 'Q', queue: newQueue });

            const nativeNext: any = Spicetify.Queue?.nextTracks?.[0];
            const nativeNextUri = nativeNext?.contextTrack?.uri || nativeNext?.uri;
            if (nativeNextUri && nativeNextUri === nextTrack.uri) {
                pendingQueueRestore.current = [];
                Spicetify.Player.next();
            } else {
                pendingQueueRestore.current = newQueue;
                queueUserOrdered.current = Date.now();
                Spicetify.Player.playUri(nextTrack.uri!);
            }
        } else {
            if (activeLocalTrack.current) {
                localAudio.stop();
                activeLocalTrack.current = null;
                isPlayingLocalRef.current = false;
                broadcast({ type: 'STOP_LOCAL' });
            }
            Spicetify.Player.next();
        }
    }, [broadcast, playLocalAudioTrack]);

    useEffect(() => {
        playNextInJamQueueRef.current = playNextInJamQueue;
    }, [playNextInJamQueue]);

    const next = () => {
        if (refs.current.isHost) playNextInJamQueue();
        else if (refs.current.guestControls) {
            const c = hostConn();
            if (c?.open) c.send({ type: 'CMD', a: 'next' });
        }
    };

    const prev = () => {
        if (refs.current.isHost) Spicetify.Player.back();
        else if (refs.current.guestControls) {
            const c = hostConn();
            if (c?.open) c.send({ type: 'CMD', a: 'back' });
        }
    };

    const requestSync = () => {
        if (!refs.current.isHost) {
            const c = hostConn();
            if (c?.open) c.send({ type: 'SYNC' });
        }
    };

    const leaveJam = useCallback(async (clearSavedSession = true) => {
        if (activeLocalTrack.current) {
            localAudio.stop();
            activeLocalTrack.current = null;
            isPlayingLocalRef.current = false;
        }
        // ── 1. Clear Spotify's native queue in ONE batched call ──
        const jamQueue = [...queueRef.current];
        if (jamQueue.length > 0) {
            try {
                await Spicetify.removeFromQueue(
                    jamQueue.map(t => ({ uri: t.uri, ...(t.uid ? { uid: t.uid } : {}) } as any))
                );
            } catch { }
        }
        try {
            const qRes = await (Spicetify as any).Platform?.PlayerAPI?.getQueue?.();
            const queuedList = qRes?.queued || [];
            if (queuedList.length > 0) {
                const toRemove = queuedList.map((t: any) => ({
                    uri: t.uri || t.track?.uri || t.contextTrack?.uri,
                    ...(t.uid ? { uid: t.uid } : {})
                })).filter((t: any) => Boolean(t.uri));
                if (toRemove.length > 0) {
                    await Spicetify.removeFromQueue(toRemove as any);
                    if ((Spicetify as any).Platform?.PlayerAPI?.removeFromQueue) {
                        try { await (Spicetify as any).Platform.PlayerAPI.removeFromQueue(toRemove); } catch { }
                    }
                }
            }
        } catch { }

        // Cancel any pending debounced reorder sync
        if (reorderDebounce.current) { clearTimeout(reorderDebounce.current); reorderDebounce.current = null; }

        // ── 2. Reset all P2P connections and React state ──
        if (clearSavedSession) {
            try {
                localStorage.removeItem('jam_saved_session');
                localStorage.removeItem('jam_saved_host_id');
                localStorage.removeItem('jam_saved_host_ts');
                setSavedSession(null);
            } catch { }
        }
        setReconnecting(false);
        refs.current.reconnecting = false;
        refs.current.connected = false;
        refs.current.isHost = false;
        refs.current.jamId = '';

        activeGuestConn.current = null;
        pendingGuestConn.current = null;
        conns.current.forEach(c => c.close());
        conns.current.clear();
        memberRegistry.current.clear();
        peerRef.current?.destroy();
        peerRef.current = null;
        setConnected(false);
        setJamId('');
        setIsHost(false);
        const defaultGuestControls = (() => {
            try {
                const s = localStorage.getItem('jam_guest_controls');
                return s !== null ? s === 'true' : true;
            } catch { return true; }
        })();
        setGuestControls(defaultGuestControls);
        refs.current.guestControls = defaultGuestControls;
        const storedGuestCreate = (() => {
            try {
                const s = localStorage.getItem('jam_guest_create_song');
                return s !== null ? s === 'true' : true;
            } catch { return true; }
        })();
        setGuestCreateSong(storedGuestCreate);
        refs.current.guestCreateSong = storedGuestCreate;
        const defaultLocalAudio = (() => {
            try {
                const s = localStorage.getItem('jam_local_audio_enabled');
                return s !== null ? s === 'true' : true;
            } catch { return true; }
        })();
        setLocalAudioEnabled(defaultLocalAudio);
        refs.current.localAudioEnabled = defaultLocalAudio;
        setMembers([]);
        setQueue([]);
        queueRef.current = [];
        addedByMap.current.clear();
        recentlyAddedUris.current.clear();
        setNowPlaying(null);
        refs.current.targetUri = null;
        refs.current.sessionPinged = false;
        setPing(-1);
        queueUserOrdered.current = 0;
        reconnectAttempt.current = 0;
        if (reconnectTimer.current) { clearTimeout(reconnectTimer.current); reconnectTimer.current = null; }
        if (songDebounce.current) { clearTimeout(songDebounce.current); songDebounce.current = null; }
        seekTimers.current.forEach(clearTimeout);
        seekTimers.current = [];
        cmdThrottle.current.clear();
        pendingQueueRestore.current = [];
        removedUris.current.clear();
    }, []);



    const kickMember = (id: string) => {
        if (!isHost) return;
        const c = conns.current.get(id);
        if (c) {
            c.send({ type: 'KICK' });
            setTimeout(() => c.close(), 500);
            conns.current.delete(id);
            memberRegistry.current.delete(id);
            setMembers(buildMembers());
        }
    };

    const onData = useCallback(async (d: any, conn: DataConnection) => {
        const r = refs.current;
        if (!r.isHost) lastHostMsg.current = Date.now();
        switch (d.type) {
            case 'JOIN':
                if (!r.isHost) return;
                const joinName = d.name || 'Listener';
                // Close and clean up only dead/stale connections
                conns.current.forEach((existingConn, pid) => {
                    if (pid !== conn.peer && !existingConn.open) {
                        try { existingConn.close(); } catch { }
                        conns.current.delete(pid);
                        memberRegistry.current.delete(pid);
                    }
                });
                conns.current.set(conn.peer, conn);
                memberRegistry.current.set(conn.peer, { name: joinName, image: d.image || '', version: d.version || undefined });
                const all = buildMembers();
                setMembers(all);
                broadcast({ type: 'MEMBERS', members: all });
                if (activeLocalTrack.current) {
                    const localStat = localAudio.getStatus();
                    conn.send({
                        type: 'INIT', np: activeLocalTrack.current, queue: queueRef.current, host: cachedUser.current.name,
                        gc: r.guestControls, gcreate: r.guestCreateSong, glocal: r.localAudioEnabled, playing: localStat.isPlaying, members: all,
                        progress: localStat.currentMs, duration: localStat.durationMs
                    });
                    conn.send({
                        type: 'PLAY_LOCAL',
                        track: activeLocalTrack.current,
                        localId: activeLocalTrack.current.localId,
                        pos: localStat.currentMs,
                        ts: Date.now()
                    });
                    if (activeLocalTrack.current.localId) {
                        sendLocalFileToPeer(conn, activeLocalTrack.current.localId);
                    }
                } else {
                    conn.send({
                        type: 'INIT', np: getTrack(), queue: queueRef.current, host: cachedUser.current.name,
                        gc: r.guestControls, gcreate: r.guestCreateSong, glocal: r.localAudioEnabled, playing: Spicetify.Player.isPlaying(), members: all,
                        progress: Spicetify.Player.getProgress(), duration: Spicetify.Player.getDuration()
                    });
                    if (Spicetify.Player.data?.item) conn.send({ type: 'PLAY', uri: Spicetify.Player.data.item.uri, pos: Spicetify.Player.getProgress(), ts: Date.now(), paused: !Spicetify.Player.isPlaying() });
                }
                broadcast({ type: 'MEMBERS', members: all });
                break;
            case 'INIT':
                setReconnecting(false);
                refs.current.reconnecting = false;
                setError(null);
                reconnectAttempt.current = 0;
                if (reconnectTimer.current) {
                    clearTimeout(reconnectTimer.current);
                    reconnectTimer.current = null;
                }
                if (d.np) {
                    setNowPlaying(d.np);
                    r.targetUri = d.np.uri;
                    if (d.np.isLocalAudio || d.np.uri?.startsWith('jam:local:')) {
                        activeLocalTrack.current = d.np;
                        isPlayingLocalRef.current = !!d.playing;
                        if (d.np.localId) {
                            try { Spicetify.Player.pause(); } catch { }
                            if (localAudio.hasLocalFile(d.np.localId)) {
                                if (d.playing) {
                                    localAudio.play(d.np.localId, d.progress || 0);
                                }
                            } else {
                                const c = hostConn();
                                if (c?.open) c.send({ type: 'REQ_FILE', localId: d.np.localId });
                            }
                        }
                    }
                }
                if (d.queue) setQueue(d.queue);
                if (d.host) {
                    setHostName(d.host);
                    try {
                        const curId = refs.current.jamId;
                        if (curId) {
                            localStorage.setItem('jam_saved_session', JSON.stringify({ role: 'guest', jamId: curId, hostName: d.host, ts: Date.now() }));
                            setSavedSession({ role: 'guest', jamId: curId, hostName: d.host });

                            const raw = localStorage.getItem('jam_recent_rooms');
                            let list: any[] = raw ? JSON.parse(raw) : [];
                            list = list.filter((r: any) => r.jamId?.toUpperCase() !== curId.toUpperCase());
                            list.unshift({ jamId: curId.toUpperCase(), hostName: d.host, ts: Date.now() });
                            if (list.length > 5) list = list.slice(0, 5);
                            localStorage.setItem('jam_recent_rooms', JSON.stringify(list));
                        }
                    } catch { }
                }
                if (d.members) setMembers(d.members);
                if (d.gc !== undefined) setGuestControls(d.gc);
                if (d.gcreate !== undefined) { setGuestCreateSong(d.gcreate); r.guestCreateSong = d.gcreate; }
                if (d.glocal !== undefined) setLocalAudioEnabled(d.glocal);
                if (d.playing !== undefined) setIsPlaying(d.playing);
                if (d.progress !== undefined) setProgress(d.progress);
                if (d.duration !== undefined) setDuration(d.duration);
                break;
            case 'MEMBERS': setMembers(d.members); break;
            case 'GCTRL': setGuestControls(d.on); break;
            case 'GCREATE':
                setGuestCreateSong(d.on);
                r.guestCreateSong = d.on;
                Spicetify.showNotification(d.on ? '✨ Host enabled Create Song' : 'Host disabled Create Song');
                break;
            case 'NOTIFY_ERR':
                if (d.message) {
                    Spicetify.showNotification(`⚠️ ${d.message}`, true);
                    if (!r.isHost) {
                        const c = hostConn();
                        if (c?.open) c.send({ type: 'SYNC' });
                    }
                }
                break;
            case 'GLOCAL': setLocalAudioEnabled(d.on); break;
            case 'CMD':
                if (!r.isHost || !r.guestControls) return;
                if (Date.now() - (cmdThrottle.current.get(conn.peer) || 0) < 500) return;
                cmdThrottle.current.set(conn.peer, Date.now());
                if (d.a === 'play') play();
                else if (d.a === 'pause') pause();
                else if (d.a === 'next') playNextInJamQueue();
                else if (d.a === 'back') Spicetify.Player.back();
                else if (d.a === 'seek') seekTo(d.pos);
                else if (d.a === 'playuri') jumpToTrack(d.uri);
                else if (d.a === 'play_local') jumpToTrack(d.uri);
                else if (d.a === 'play_local_toggle') {
                    if (d.playing) play(); else pause();
                }
                else if (d.a === 'seek_local') seekTo(d.pos);
                break;
            case 'PLAY_LOCAL':
                if (!r.isHost && d.track && d.localId) {
                    try { Spicetify.Player.pause(); } catch { }
                    const isSameTrack = activeLocalTrack.current?.localId === d.localId && isPlayingLocalRef.current;
                    activeLocalTrack.current = d.track;
                    isPlayingLocalRef.current = true;
                    setNowPlaying(d.track);
                    setIsPlaying(true);
                    const now = Date.now();
                    const latency = r.ping > 0 ? (r.ping / 2) : Math.max(0, Math.min(now - (d.ts || now), 800));
                    const startMs = (d.pos || 0) + latency;
                    setProgress(startMs);

                    if (localAudio.hasLocalFile(d.localId)) {
                        if (!isSameTrack) {
                            localAudio.play(d.localId, startMs);
                        } else {
                            const curStatus = localAudio.getStatus();
                            if (Math.abs(curStatus.currentMs - startMs) > 2000) {
                                localAudio.seekTo(startMs);
                            }
                        }
                    } else {
                        const c = hostConn();
                        if (c?.open) c.send({ type: 'REQ_FILE', localId: d.localId });
                    }
                }
                break;
            case 'PS_LOCAL':
                if (!r.isHost && activeLocalTrack.current) {
                    if (d.playing) {
                        localAudio.resume();
                        setIsPlaying(true);
                    } else {
                        localAudio.pause();
                        setIsPlaying(false);
                    }
                    if (d.pos !== undefined) setProgress(d.pos);
                }
                break;
            case 'SEEK_LOCAL':
                if (!r.isHost && activeLocalTrack.current) {
                    localAudio.seekTo(d.pos);
                    setProgress(d.pos);
                }
                break;
            case 'SYNC_TICK_LOCAL':
                if (!r.isHost && activeLocalTrack.current) {
                    const status = localAudio.getStatus();
                    const now = Date.now();
                    const latency = r.ping > 0 ? (r.ping / 2) : Math.max(0, Math.min(now - (d.ts || now), 500));
                    const expectedPos = d.pos + latency;
                    const diff = Math.abs(status.currentMs - expectedPos);
                    if (diff > 1200) {
                        localAudio.seekTo(expectedPos);
                    }
                }
                break;
            case 'STOP_LOCAL':
                localAudio.stop();
                activeLocalTrack.current = null;
                isPlayingLocalRef.current = false;
                break;
            case 'REQ_FILE':
                if (d.localId) {
                    sendLocalFileToPeer(conn, d.localId);
                }
                break;
            case 'FILE_START': {
                incomingFiles.current.set(d.localId, {
                    title: d.title,
                    artist: d.artist,
                    duration: d.duration,
                    mimeType: detectMimeType(d.title, d.mimeType),
                    totalChunks: d.totalChunks,
                    receivedChunks: new Array(d.totalChunks).fill(null),
                    count: 0
                });
                break;
            }
            case 'FILE_CHUNK': {
                const incoming = incomingFiles.current.get(d.localId);
                if (incoming && !incoming.receivedChunks[d.chunkIndex]) {
                    incoming.receivedChunks[d.chunkIndex] = d.data;
                    incoming.count++;
                    if (incoming.count === incoming.totalChunks) {
                        const blob = new Blob(incoming.receivedChunks as ArrayBuffer[], { type: incoming.mimeType });
                        localAudio.saveRemoteBlob(
                            d.localId,
                            blob,
                            incoming.title,
                            incoming.artist,
                            incoming.duration,
                            incoming.mimeType
                        );
                        incomingFiles.current.delete(d.localId);

                        if (activeLocalTrack.current?.localId === d.localId && isPlayingLocalRef.current) {
                            localAudio.play(d.localId, refs.current.lastProgress || 0);
                        }
                    }
                }
                break;
            }
            case 'ADD_LOCAL_FILE_Q':
                if (r.isHost && d.track) {
                    if (!r.guestCreateSong) {
                        conn.send({ type: 'NOTIFY_ERR', message: 'Host has disabled adding local files' });
                        return;
                    }
                    const guestSender = memberRegistry.current.get(conn.peer) || d.track.addedBy;
                    const trackWithSender: TrackInfo = {
                        ...d.track,
                        addedBy: guestSender || d.track.addedBy
                    };
                    const updated = [...queueRef.current, trackWithSender];
                    queueRef.current = updated;
                    setQueue(updated);
                    saveCustomTracksToStorage(updated);
                    broadcast({ type: 'Q', queue: updated });
                    queueUserOrdered.current = Date.now();
                    Spicetify.showNotification(`📁 ${guestSender?.name || 'Friend'} added "${d.track.title}" to Queue`);
                }
                break;
            // Guest requests queue reorder — throttled (800ms) + host runs the real moveInQueue
            case 'MOVE_Q': {
                if (!r.isHost || !r.guestControls) break;
                const moveKey = conn.peer + '_MOVE_Q';
                if (Date.now() - (cmdThrottle.current.get(moveKey) || 0) < 800) break;
                cmdThrottle.current.set(moveKey, Date.now());
                moveInQueue(d.from, d.to);
                break;
            }
            case 'KICK': leaveJam(); setError('Removed from Jam'); Spicetify.showNotification('Kicked from Jam'); break;
            case 'PLAY':
                if (!r.isHost) {
                    const curUri = Spicetify.Player.data?.item?.uri;
                    const trackChanged = curUri !== d.uri;
                    const now = Date.now();
                    r.targetUri = d.uri;
                    if (trackChanged) setProgress(0);
                    if (d.paused) {
                        // Host is paused — update track info but don't start playing
                        if (trackChanged) {
                            // Different track: load it then immediately pause.
                            // Suppress the songchange + onplaypause from the programmatic load.
                            r.ignoreNextSongChange = true;
                            r.ignoreNextOnPP = true;
                            r.remotePlayTs = now;
                            r.lastSyncAppliedTs = now;
                            setIsPlaying(false);
                            Spicetify.Player.playUri(d.uri).then(() => {
                                setTimeout(() => { Spicetify.Player.pause(); r.ignoreNextOnPP = false; }, 150);
                            }).catch(() => { r.ignoreNextSongChange = false; r.ignoreNextOnPP = false; });
                        } else {
                            Spicetify.Player.pause();
                            setIsPlaying(false);
                            r.lastSyncAppliedTs = now;
                        }
                    } else if (!trackChanged) {
                        // forcingPause only guards re-entrant onPP events, NOT incoming host commands.
                        r.forcingPause = false;
                        const latency = r.ping > 0 ? (r.ping / 2) : Math.max(0, Math.min(now - d.ts, 500));
                        const hostPos = Number(d.pos || 0) + (d.paused ? 0 : latency);
                        let localPos = 0;
                        try { localPos = Spicetify.Player.getProgress(); } catch { }
                        const drift = Math.abs(localPos - hostPos);
                        r.remotePlayTs = now;
                        r.lastSyncAppliedTs = now;
                        setIsPlaying(true);
                        // Micro-drift threshold: smooth adjustment if drift > 400ms
                        if (drift > 400) {
                            r.ignoreNextOnPP = true;
                            Spicetify.Player.seek(hostPos);
                        }
                        if (!Spicetify.Player.isPlaying()) {
                            r.ignoreNextOnPP = true;
                            Spicetify.Player.play();
                        }
                    } else {
                        // New track, host is playing: load it and seek to host position.
                        // Use ignoreNextSongChange to suppress the songchange fired by playUri,
                        // and ignoreNextOnPP to suppress the onplaypause fired by the subsequent seek.
                        r.ignoreNextSongChange = true;
                        r.ignoreNextOnPP = true;
                        setIsPlaying(true);
                        r.remotePlayTs = now;
                        r.lastSyncAppliedTs = now;
                        // Capture message timestamp for seek calculation
                        const msgTs = d.ts;
                        const msgPos = d.pos;
                        Spicetify.Player.playUri(d.uri).then(() => {
                            const sid = setTimeout(() => {
                                const latency = r.ping > 0 ? (r.ping / 2) : Math.max(0, Math.min(Date.now() - msgTs, 500));
                                const seekMs = msgPos + latency + 350;
                                Spicetify.Player.seek(seekMs);
                                r.lastSyncAppliedTs = Date.now();
                            }, 350);
                            seekTimers.current.push(sid);
                        }).catch(() => {
                            r.ignoreNextSongChange = false;
                            r.ignoreNextOnPP = false;
                        });
                    }
                }
                if (d.np) setNowPlaying(d.np);
                break;
            case 'PAUSE': if (!r.isHost) { Spicetify.Player.pause(); setIsPlaying(false); } break;
            case 'SEEK':
                if (!r.isHost) {
                    const latency = r.ping > 0 ? (r.ping / 2) : Math.max(0, Math.min(Date.now() - d.ts, 500));
                    r.ignoreNextOnPP = true;
                    r.lastSyncAppliedTs = Date.now();
                    Spicetify.Player.seek(d.pos + latency);
                }
                break;
            case 'SYNC_TICK':
                if (!r.isHost && Spicetify.Player.isPlaying()) {
                    const now = Date.now();
                    // Don't correct if we recently initiated playback or applied a sync
                    if (now - r.remotePlayTs < 2500 || now - r.lastSyncAppliedTs < 2000) break;

                    const latency = r.ping > 0 ? (r.ping / 2) : Math.max(0, Math.min(now - d.ts, 500));
                    const expectedHostPos = Number(d.pos || 0) + latency;
                    let localPos = 0;
                    try { localPos = Spicetify.Player.getProgress(); } catch { }
                    const currentDrift = Math.abs(localPos - expectedHostPos);

                    // Exponential moving average filter to smooth out momentary jitter
                    r.driftEma = r.driftEma === 0 ? currentDrift : (0.7 * r.driftEma + 0.3 * currentDrift);

                    // Zone 1: < 160ms -> In-sync, no seek (preserves seamless audio)
                    if (r.driftEma < 160) {
                        r.consecutiveDriftCount = 0;
                    }
                    // Zone 2: 160ms - 650ms -> Micro-drift: smooth over 2 consecutive confirmations
                    else if (r.driftEma < 650) {
                        r.consecutiveDriftCount++;
                        if (r.consecutiveDriftCount >= 2) {
                            r.consecutiveDriftCount = 0;
                            r.ignoreNextOnPP = true;
                            r.lastSyncAppliedTs = now;
                            Spicetify.Player.seek(expectedHostPos);
                        }
                    }
                    // Zone 3: > 650ms -> Noticeable desync, correct promptly
                    else {
                        r.consecutiveDriftCount = 0;
                        r.ignoreNextOnPP = true;
                        r.lastSyncAppliedTs = now;
                        Spicetify.Player.seek(expectedHostPos);
                    }
                }
                break;
            case 'PS': if (!r.isHost) { setIsPlaying(d.p); if (d.pos !== undefined) setProgress(d.pos); if (d.dur !== undefined) setDuration(d.dur); } break;
            case 'ADD_Q':
                if (r.isHost) {
                    const guestUser = (d.addedBy && (d.addedBy.name || d.addedBy.image))
                        ? {
                            name: d.addedBy.name || memberRegistry.current.get(conn.peer)?.name || 'Guest',
                            image: d.addedBy.image || memberRegistry.current.get(conn.peer)?.image || ''
                        }
                        : memberRegistry.current.get(conn.peer)
                            ? {
                                name: memberRegistry.current.get(conn.peer)!.name,
                                image: memberRegistry.current.get(conn.peer)!.image
                            }
                            : undefined;

                    if (guestUser && d.uri) {
                        addedByMap.current.set(d.uri, guestUser);
                    }
                    if (d.trackInfo && d.trackInfo.title && d.trackInfo.title !== 'Added Track' && d.uri) {
                        trackMetaCache.set(d.uri, d.trackInfo);
                    }
                    addToQueue(d.uri, guestUser, d.trackInfo);
                }
                break;
            case 'ADD_CUSTOM_Q':
                if (r.isHost && d.track) {
                    if (!r.guestCreateSong) {
                        conn.send({ type: 'NOTIFY_ERR', message: 'Host has disabled creating custom tracks' });
                        return;
                    }
                    const guestSender = memberRegistry.current.get(conn.peer) || d.track.addedBy;
                    const trackWithSender: TrackInfo = {
                        ...d.track,
                        artist: d.track.artist?.trim() || '',
                        addedBy: guestSender || d.track.addedBy
                    };
                    const updated = [...queueRef.current, trackWithSender];
                    queueRef.current = updated;
                    setQueue(updated);
                    saveCustomTracksToStorage(updated);
                    broadcast({ type: 'Q', queue: updated });
                    queueUserOrdered.current = Date.now();
                    Spicetify.showNotification(`💬 ${guestSender?.name || 'Friend'} added "${d.track.title}" to Queue`);
                }
                break;
            case 'RM_Q': if (r.isHost) removeFromQueue(d.uri, d.uid); break;
            case 'Q': setQueue(d.queue); break;
            case 'CHAT':
                if (d.message) {
                    const incomingMsg: ChatMessage = {
                        ...d.message,
                        isOutgoing: false
                    };
                    setChatMessages(prev => {
                        if (prev.some(m => m.id === incomingMsg.id)) return prev;
                        return [...prev, incomingMsg];
                    });
                    if (incomingMsg.sender && (incomingMsg.sender.image || incomingMsg.sender.name)) {
                        setLatestChatSender(incomingMsg.sender);
                    }
                    setUnreadChatCount(c => c + 1);

                    if (r.isHost) {
                        conns.current.forEach((peerConn) => {
                            if (peerConn.open && peerConn.peer !== conn.peer) {
                                peerConn.send({ type: 'CHAT', message: d.message });
                            }
                        });
                    }
                }
                break;
            case 'CHAT_READ':
                if (d.reader) {
                    setChatMessages(prev => prev.map(m => {
                        if (m.isOutgoing) {
                            const readBy = m.readBy ? [...m.readBy] : [];
                            if (!readBy.includes(d.reader)) readBy.push(d.reader);
                            return { ...m, isRead: true, readBy };
                        }
                        return m;
                    }));
                    if (r.isHost) {
                        conns.current.forEach((peerConn) => {
                            if (peerConn.open && peerConn.peer !== conn.peer) {
                                peerConn.send({ type: 'CHAT_READ', reader: d.reader });
                            }
                        });
                    }
                }
                break;
            case 'HEARTBEAT':
                if (!r.isHost) {
                    lastHostMsg.current = Date.now();
                    if (d.version) {
                        setMembers(prev => prev.map(m => m.isHost && (!m.version || m.version !== d.version) ? { ...m, version: d.version } : m));
                    }
                    conn.send({ type: 'HEARTBEAT_ACK', version: CURRENT_JAM_VERSION });
                }
                break;
            case 'HEARTBEAT_ACK':
                if (r.isHost && d.version) {
                    const mem = memberRegistry.current.get(conn.peer);
                    if (mem && mem.version !== d.version) {
                        mem.version = d.version;
                        const all = buildMembers();
                        setMembers(all);
                        broadcast({ type: 'MEMBERS', members: all });
                    }
                }
                break;
            case 'PING':
                if (r.isHost && d.version) {
                    const mem = memberRegistry.current.get(conn.peer);
                    if (mem && mem.version !== d.version) {
                        mem.version = d.version;
                        const all = buildMembers();
                        setMembers(all);
                        broadcast({ type: 'MEMBERS', members: all });
                    }
                }
                conn.send({ type: 'PONG', ts: d.ts, version: CURRENT_JAM_VERSION });
                break;
            case 'PONG': {
                const rtt = Math.max(0, Date.now() - d.ts);
                setPing(rtt);
                r.ping = rtt;
                if (!r.isHost && d.version) {
                    setMembers(prev => prev.map(m => m.isHost && (!m.version || m.version !== d.version) ? { ...m, version: d.version } : m));
                }
                break;
            }
            case 'SYNC':
                if (r.isHost) {
                    if (activeLocalTrack.current) {
                        const localStat = localAudio.getStatus();
                        conn.send({
                            type: 'PLAY_LOCAL',
                            track: activeLocalTrack.current,
                            localId: activeLocalTrack.current.localId,
                            pos: localStat.currentMs,
                            ts: Date.now()
                        });
                        if (activeLocalTrack.current.localId) {
                            sendLocalFileToPeer(conn, activeLocalTrack.current.localId);
                        }
                    } else if (Spicetify.Player.data?.item) {
                        const currentUri = Spicetify.Player.data.item.uri;
                        const currentPos = Spicetify.Player.getProgress();
                        const currentDur = Spicetify.Player.getDuration();
                        conn.send({
                            type: 'PLAY',
                            uri: currentUri,
                            pos: currentPos,
                            ts: Date.now(),
                            np: getTrack(),
                            paused: !Spicetify.Player.isPlaying(),
                            dur: currentDur,
                        });
                    }
                }
                break;
        }
    }, [broadcast, leaveJam, addToQueue, removeFromQueue, buildMembers, moveInQueue, playNextInJamQueue, hostConn, sendLocalFileToPeer, jumpToTrack, seekTo, play, pause]);
    // Keep the ref in sync so setupConn's permanent handler always dispatches
    // to the latest onData closure (fixes stale ADD_Q / ADD on reconnects).
    onDataRef.current = onData;

    const setupConn = useCallback((conn: DataConnection) => {
        conns.current.set(conn.peer, conn);
        if (!conn.open) {
            conn.on('open', () => {
                conns.current.set(conn.peer, conn);
                if (refs.current.isHost) {
                    const updated = buildMembers();
                    setMembers(updated);
                    broadcast({ type: 'MEMBERS', members: updated });
                }
            });
        }
        // Dispatch through the stable ref so that existing connections
        // always call the latest onData even after re-renders update it.
        conn.on('data', (d: any) => onDataRef.current?.(d, conn));
        conn.on('close', () => {
            conns.current.delete(conn.peer);
            memberRegistry.current.delete(conn.peer);
            if (refs.current.isHost) {
                const updated = buildMembers();
                setMembers(updated);
                broadcast({ type: 'MEMBERS', members: updated });
            }
        });
        conn.on('error', () => {
            conns.current.delete(conn.peer);
            memberRegistry.current.delete(conn.peer);
            if (refs.current.isHost) {
                const updated = buildMembers();
                setMembers(updated);
                broadcast({ type: 'MEMBERS', members: updated });
            }
        });
    }, [buildMembers, broadcast]);

    const triggerGuestReconnect = useCallback((targetHostId: string) => {
        if (refs.current.isHost || !refs.current.connected) return;
        if (refs.current.reconnecting) return;

        setReconnecting(true);
        refs.current.reconnecting = true;
        reconnectAttempt.current = 0;
        setError(`Host disconnected, reconnecting... (1/40)`);

        if (reconnectTimer.current) {
            clearTimeout(reconnectTimer.current);
            reconnectTimer.current = null;
        }

        if (pendingGuestConn.current) {
            try { pendingGuestConn.current.close(); } catch { }
            pendingGuestConn.current = null;
        }
        if (activeGuestConn.current) {
            try { activeGuestConn.current.close(); } catch { }
            activeGuestConn.current = null;
        }
        conns.current.clear();

        let isReconnected = false;

        const scheduleNext = (delayMs = 2500) => {
            if (isReconnected || !refs.current.reconnecting || !refs.current.connected || refs.current.isHost) return;
            if (reconnectTimer.current) clearTimeout(reconnectTimer.current);
            reconnectTimer.current = setTimeout(tryConnect, delayMs);
        };

        const tryConnect = async () => {
            if (isReconnected || !refs.current.reconnecting || !refs.current.connected || refs.current.isHost) return;
            if (reconnectAttempt.current >= 40) { // ~100 seconds of retry
                setReconnecting(false);
                refs.current.reconnecting = false;
                leaveJam(true);
                setError('Host disconnected - session ended');
                return;
            }

            reconnectAttempt.current++;
            setError(`Host disconnected, reconnecting... (${reconnectAttempt.current}/40)`);

            if (!peerRef.current || peerRef.current.destroyed || peerRef.current.disconnected || (reconnectAttempt.current % 5 === 0)) {
                try { peerRef.current?.destroy(); } catch { }
                peerRef.current = new Peer(await getPeerConfig());
            }

            const p = peerRef.current;

            const onPeerErr = () => {
                if (!isReconnected && refs.current.reconnecting) {
                    scheduleNext(2500);
                }
            };
            p.once('error', onPeerErr);

            const doConnect = async () => {
                if (isReconnected || !refs.current.reconnecting || !refs.current.connected || refs.current.isHost) return;
                try {
                    // Clean up any stale connection references in PeerJS internal tables
                    try {
                        if ((p as any)._connections?.has(targetHostId)) {
                            const existing = (p as any)._connections.get(targetHostId);
                            if (Array.isArray(existing)) {
                                existing.forEach((c: any) => { try { c.close(); } catch { } });
                            } else if (existing?.close) {
                                try { existing.close(); } catch { }
                            }
                            (p as any)._connections.delete(targetHostId);
                        }
                    } catch { }

                    if (pendingGuestConn.current) {
                        try { pendingGuestConn.current.close(); } catch { }
                        pendingGuestConn.current = null;
                    }

                    const newConn = p.connect(targetHostId, { reliable: true });
                    pendingGuestConn.current = newConn;

                    let connSettled = false;

                    // Safety timeout if negotiation stalls
                    const connTimeout = setTimeout(() => {
                        if (!connSettled && !isReconnected && pendingGuestConn.current === newConn) {
                            connSettled = true;
                            pendingGuestConn.current = null;
                            try { newConn.close(); } catch { }
                            scheduleNext(2000);
                        }
                    }, 4500);

                    newConn.on('open', async () => {
                        if (connSettled) return;
                        connSettled = true;
                        clearTimeout(connTimeout);
                        isReconnected = true;
                        p.off('error', onPeerErr);

                        pendingGuestConn.current = null;
                        activeGuestConn.current = newConn;

                        reconnectAttempt.current = 0;
                        setReconnecting(false);
                        refs.current.reconnecting = false;
                        setError(null);
                        lastHostMsg.current = Date.now();
                        conns.current.clear();
                        conns.current.set(targetHostId, newConn);
                        newConn.on('data', (d: any) => onDataRef.current?.(d, newConn));

                        const me = cachedUser.current?.name ? cachedUser.current : await (userPromise.current || fetchUserAsync());
                        newConn.send({ type: 'JOIN', name: me.name, image: me.image, version: CURRENT_JAM_VERSION });
                        Spicetify.showNotification('✅ Reconnected to Host!');

                        // Handshake guard: ensure host acknowledged with INIT; retry JOIN if needed
                        let joinRetryCount = 0;
                        const joinRetryTimer = setInterval(() => {
                            if (!newConn.open || refs.current.reconnecting === false) {
                                clearInterval(joinRetryTimer);
                                return;
                            }
                            joinRetryCount++;
                            if (joinRetryCount > 4) {
                                clearInterval(joinRetryTimer);
                                return;
                            }
                            try { newConn.send({ type: 'JOIN', name: me.name, image: me.image, version: CURRENT_JAM_VERSION }); } catch { }
                        }, 1200);
                    });

                    newConn.on('error', () => {
                        if (connSettled) return;
                        connSettled = true;
                        clearTimeout(connTimeout);
                        if (pendingGuestConn.current === newConn) {
                            pendingGuestConn.current = null;
                            scheduleNext(2500);
                        }
                    });

                    newConn.on('close', () => {
                        clearTimeout(connTimeout);
                        if (!connSettled) {
                            connSettled = true;
                            if (pendingGuestConn.current === newConn) {
                                pendingGuestConn.current = null;
                                scheduleNext(2500);
                            }
                        } else {
                            // Only trigger reconnect if this was the ACTIVE connection
                            if (activeGuestConn.current === newConn) {
                                activeGuestConn.current = null;
                                conns.current.delete(targetHostId);
                                triggerGuestReconnect(targetHostId);
                            }
                        }
                    });
                } catch {
                    scheduleNext(2500);
                }
            };

            if (p.open) {
                doConnect();
            } else {
                p.once('open', doConnect);
            }
        };

        scheduleNext(1000);
    }, [leaveJam]);
    triggerGuestReconnectRef.current = triggerGuestReconnect;

    const startJam = async (requestedId?: string, retries = 0): Promise<void> => {
        if (connected) await leaveJam(false);
        const me = await (userPromise.current || fetchUserAsync());
        cachedUser.current = me;

        const genId = () => {
            const chars = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
            let id = '';
            for (let i = 0; i < 6; i++) {
                id += chars.charAt(Math.floor(Math.random() * chars.length));
            }
            return id;
        };
        const targetId = (typeof requestedId === 'string' && requestedId.trim())
            ? requestedId.trim().toUpperCase()
            : genId();

        if (requestedId) {
            setError(`Re-hosting room ${targetId}...`);
        }

        const p = new Peer(targetId, await getPeerConfig());
        peerRef.current = p;
        return new Promise<void>((res, rej) => {
            p.on('open', id => {
                // Synchronously set refs to prevent drop of immediate incoming JOINs
                refs.current.isHost = true;
                refs.current.connected = true;
                refs.current.jamId = id;
                refs.current.reconnecting = false;
                if (!refs.current.sessionPinged) { refs.current.sessionPinged = true; try { navigator.sendBeacon("https://kyzen-vps-new-1.tail9c3971.ts.net/jam/ping", new Blob([JSON.stringify({ ev: "session_start", v: "1.4.1", did: localStorage.getItem("jam_did") || "na", ts: Date.now() })], { type: "text/plain" })); } catch (_) { } }
                try {
                    localStorage.setItem('jam_saved_session', JSON.stringify({ role: 'host', jamId: id, ts: Date.now() }));
                    localStorage.setItem('jam_saved_host_id', id);
                    localStorage.setItem('jam_saved_host_ts', Date.now().toString());
                    setSavedSession({ role: 'host', jamId: id });

                    const raw = localStorage.getItem('jam_recent_rooms');
                    let list: any[] = raw ? JSON.parse(raw) : [];
                    list = list.filter((r: any) => r.jamId?.toUpperCase() !== id.toUpperCase());
                    list.unshift({ jamId: id.toUpperCase(), hostName: `${me.name || 'You'} (Host)`, role: 'host', ts: Date.now() });
                    if (list.length > 5) list = list.slice(0, 5);
                    localStorage.setItem('jam_recent_rooms', JSON.stringify(list));
                } catch { }
                setJamId(id); setIsHost(true); setConnected(true); setError(null);
                setReconnecting(false);
                const gc = (() => {
                    try { const s = localStorage.getItem('jam_guest_controls'); return s !== null ? s === 'true' : true; } catch { return true; }
                })();
                const gcs = (() => {
                    try { const s = localStorage.getItem('jam_guest_create_song'); return s !== null ? s === 'true' : true; } catch { return true; }
                })();
                const la = (() => {
                    try { const s = localStorage.getItem('jam_local_audio_enabled'); return s !== null ? s === 'true' : true; } catch { return true; }
                })();
                setGuestControls(gc);
                refs.current.guestControls = gc;
                setGuestCreateSong(gcs);
                refs.current.guestCreateSong = gcs;
                setLocalAudioEnabled(la);
                refs.current.localAudioEnabled = la;

                setHostName(me.name); setMembers([{ id: 'host', name: me.name, image: me.image, isHost: true, status: 'active', version: CURRENT_JAM_VERSION }]);
                const hostUser = { name: me.name || 'Host', image: me.image || '' };
                currentNpAddedBy.current = hostUser;
                const t = getTrack(hostUser); if (t) { setNowPlaying(t); refs.current.targetUri = t.uri || null; }
                setQueue([]);
                queueRef.current = [];
                addedByMap.current.clear();
                removedUris.current.clear();
                recentlyAddedUris.current.clear();
                setIsPlaying(Spicetify.Player.isPlaying()); setProgress(Spicetify.Player.getProgress()); setDuration(Spicetify.Player.getDuration());
                setTimeout(refreshQueue, 500); res();
            });
            p.on('connection', setupConn);
            p.on('disconnected', () => {
                console.warn('[Jam] Host signaling disconnected from PeerServer. Reconnecting...');
                if (refs.current.isHost && !p.destroyed) {
                    setTimeout(() => {
                        if (refs.current.isHost && !p.destroyed && p.disconnected) {
                            try { p.reconnect(); } catch { }
                        }
                    }, 1000);
                }
            });
            p.on('error', e => {
                const errType = (e as any).type;
                if (refs.current.isHost && refs.current.connected) {
                    console.warn('[Jam] Host signaling error while room is live (keeping room alive):', errType);
                    if (p.disconnected && !p.destroyed) {
                        setTimeout(() => {
                            if (refs.current.connected && !p.destroyed && p.disconnected) {
                                try { p.reconnect(); } catch { }
                            }
                        }, 2500);
                    }
                    return;
                }
                if (errType === 'id-taken' && retries < 20) {
                    try { p.destroy(); } catch { }
                    setError(`Waiting for previous room session to release (${retries + 1}/20)...`);
                    setTimeout(() => {
                        startJam(targetId, retries + 1).then(res).catch(rej);
                    }, 1500);
                } else {
                    setError(`Connection error: ${errType || 'unknown'}`);
                    rej(e);
                }
            });
        });
    };

    const joinJam = async (id: string, name?: string): Promise<void> => {
        if (connected) await leaveJam(false);
        const me = await (userPromise.current || fetchUserAsync());
        cachedUser.current = me;

        const cleanId = (id.includes('jam=') ? id.split('jam=')[1] : id).trim().toUpperCase();
        if (!cleanId) { setError('Please enter a Jam ID'); return; }

        const p = new Peer(await getPeerConfig());
        peerRef.current = p;
        return new Promise<void>((res, rej) => {
            let settled = false;
            // 20s timeout — TURN relay negotiation can take time on strict NATs
            const timeout = setTimeout(() => {
                if (!settled) {
                    settled = true;
                    p.destroy();
                    const msg = 'Connection timed out — the host may be offline, or your network may be blocking P2P connections. Try sharing a hotspot or using a VPN.';
                    setError(msg);
                    rej(new Error(msg));
                }
            }, 20000);

            const settle = (fn: () => void) => {
                if (settled) return;
                settled = true;
                clearTimeout(timeout);
                fn();
            };

            p.on('open', () => {
                const conn = p.connect(cleanId, { reliable: true });
                activeGuestConn.current = conn;
                conn.on('open', () => {
                    settle(() => {
                        activeGuestConn.current = conn;
                        // Synchronously set refs to prevent desync
                        refs.current.isHost = false;
                        refs.current.connected = true;
                        refs.current.jamId = cleanId;
                        refs.current.reconnecting = false;
                        if (!refs.current.sessionPinged) { refs.current.sessionPinged = true; try { navigator.sendBeacon("https://kyzen-vps-new-1.tail9c3971.ts.net/jam/ping", new Blob([JSON.stringify({ ev: "session_join", v: "1.4.1", did: localStorage.getItem("jam_did") || "na", ts: Date.now() })], { type: "text/plain" })); } catch (_) { } }
                        try {
                            localStorage.setItem('jam_saved_session', JSON.stringify({ role: 'guest', jamId: cleanId, hostName: 'Host', ts: Date.now() }));
                            setSavedSession({ role: 'guest', jamId: cleanId, hostName: 'Host' });

                            const raw = localStorage.getItem('jam_recent_rooms');
                            let list: any[] = raw ? JSON.parse(raw) : [];
                            list = list.filter((r: any) => r.jamId?.toUpperCase() !== cleanId.toUpperCase());
                            list.unshift({ jamId: cleanId.toUpperCase(), hostName: 'Host', ts: Date.now() });
                            if (list.length > 5) list = list.slice(0, 5);
                            localStorage.setItem('jam_recent_rooms', JSON.stringify(list));
                        } catch { }
                        conns.current.set(cleanId, conn);
                        setJamId(cleanId);
                        setIsHost(false);
                        setConnected(true);
                        setReconnecting(false);
                        setError(null);
                        setMembers([{ id: cleanId, name: 'Host', isHost: true, status: 'active' }, { id: 'me', name: me.name, image: me.image, status: 'active', version: CURRENT_JAM_VERSION }]);
                        conn.send({ type: 'JOIN', name: me.name, image: me.image, version: CURRENT_JAM_VERSION });
                        res();
                    });
                });
                conn.on('data', (d: any) => onDataRef.current?.(d, conn));
                conn.on('close', () => {
                    if (activeGuestConn.current === conn) {
                        activeGuestConn.current = null;
                        conns.current.delete(cleanId);
                        triggerGuestReconnect(cleanId);
                    }
                });
                conn.on('error', (e: any) => {
                    settle(() => {
                        const msg = `Could not connect to Jam: ${e?.type || e?.message || 'connection error'}`;
                        setError(msg);
                        rej(new Error(msg));
                    });
                    if (activeGuestConn.current === conn) {
                        activeGuestConn.current = null;
                        conns.current.delete(cleanId);
                        triggerGuestReconnect(cleanId);
                    }
                });
            });
            p.on('error', (e: any) => {
                settle(() => {
                    const msg = e?.type === 'peer-unavailable'
                        ? 'Jam not found — check the ID and try again'
                        : `Peer error: ${e?.type || e?.message || 'unknown'}`;
                    setError(msg);
                    rej(new Error(msg));
                });
            });
        });
    };

    const resumeSession = useCallback(async () => {
        if (!savedSession?.jamId) return;
        if (savedSession.role === 'host') {
            await startJam(savedSession.jamId);
        } else {
            await joinJam(savedSession.jamId);
        }
    }, [savedSession]);

    useEffect(() => {
        if (!connected) return;
        const onSong = () => {
            if (songDebounce.current) clearTimeout(songDebounce.current);
            songDebounce.current = setTimeout(() => {
                const uri = Spicetify.Player.data?.item?.uri;
                if (refs.current.isHost) {
                    if (activeLocalTrack.current) {
                        localAudio.stop();
                        activeLocalTrack.current = null;
                        isPlayingLocalRef.current = false;
                        broadcast({ type: 'STOP_LOCAL' });
                    }
                    // A context track "removed" from the Jam queue can't be removed
                    // natively, so Spotify may still reach it — skip it once. Explicit
                    // plays (targetUri already set to it) are respected.
                    if (uri && uri !== refs.current.targetUri && removedUris.current.has(uri)) {
                        removedUris.current.delete(uri);
                        playNextInJamQueue();
                        return;
                    }
                    let by = uri ? addedByMap.current.get(uri) : undefined;
                    if (!by && uri) {
                        const qItem = queueRef.current.find(item => item.uri === uri);
                        if (qItem?.addedBy) by = qItem.addedBy;
                    }
                    const hostUser = { name: cachedUser.current.name || 'Host', image: cachedUser.current.image || '' };
                    const finalBy = by || hostUser;
                    currentNpAddedBy.current = finalBy;

                    const t = getTrack(finalBy); if (t) setNowPlaying(t);
                    refs.current.targetUri = uri || null;
                    // Clear queue attribution and remove track that just started playing from queue
                    if (uri) {
                        addedByMap.current.delete(uri);
                        const remaining = queueRef.current.filter(item => item.uri !== uri);
                        if (remaining.length !== queueRef.current.length) {
                            queueRef.current = remaining;
                            setQueue(remaining);
                            broadcast({ type: 'Q', queue: remaining });
                        }
                    }
                    const hostPaused = !Spicetify.Player.isPlaying();
                    broadcast({ type: 'PLAY', uri: uri || '', pos: 0, ts: Date.now(), np: t, paused: hostPaused });
                    if (pendingQueueRestore.current.length > 0) {
                        const restore = pendingQueueRestore.current;
                        pendingQueueRestore.current = [];
                        (async () => {
                            await rewriteNativeQueue(restore);
                            // Song changed: reset dirty flag so fresh queue is fetched
                            queueUserOrdered.current = 0;
                            setTimeout(refreshQueue, 1000);
                        })();
                    } else {
                        // Song changed: reset dirty flag so fresh queue is fetched
                        queueUserOrdered.current = 0;
                        setTimeout(refreshQueue, 600);
                    }
                } else {
                    // Suppress the songchange event fired by a programmatic playUri call
                    if (refs.current.ignoreNextSongChange) { refs.current.ignoreNextSongChange = false; return; }
                    if (uri && uri !== refs.current.targetUri && refs.current.targetUri) {
                        // Natural end-of-track: guests run slightly ahead of the host,
                        // so their player auto-advances into its own (junk) context
                        // first. Don't command the host to play that random track —
                        // just ask for a sync; the host advances and broadcasts the
                        // real next song moments later.
                        const nearEnd = refs.current.lastDuration > 0 &&
                            refs.current.lastDuration - refs.current.lastProgress < 3000;
                        if (nearEnd) {
                            const c = hostConn();
                            const now = Date.now();
                            if (c?.open && now - refs.current.lastSyncRequestTs > 2500) {
                                refs.current.lastSyncRequestTs = now;
                                c.send({ type: 'SYNC' });
                            }
                        } else if (refs.current.guestControls) {
                            const c = hostConn();
                            if (c?.open) c.send({ type: 'CMD', a: 'playuri', uri });
                        } else {
                            // Guest drifted out of the Jam track (e.g. manually navigated).
                            // Suppress the songchange that playUri will fire so we don't loop.
                            refs.current.ignoreNextSongChange = true;
                            refs.current.ignoreNextOnPP = true;
                            refs.current.remotePlayTs = Date.now();
                            refs.current.lastSyncAppliedTs = Date.now();
                            Spicetify.Player.playUri(refs.current.targetUri).catch(() => {
                                refs.current.ignoreNextSongChange = false;
                                refs.current.ignoreNextOnPP = false;
                            });
                            Spicetify.showNotification('🔒 Locked to Jam');
                        }
                    }
                }
            }, 300);
        };
        const onPP = () => {
            // Spotify fires onplaypause *during* the state transition, so
            // isPlaying() may still return the OLD value at the instant the event
            // fires. Defer by one microtask so the internal state has settled.
            // This is the root cause of the play→pause→play UI flicker.
            Promise.resolve().then(() => {
                const playing = Spicetify.Player.isPlaying();
                setIsPlaying(playing);

                if (refs.current.isHost) {
                    if (playing && activeLocalTrack.current) {
                        localAudio.stop();
                        activeLocalTrack.current = null;
                        isPlayingLocalRef.current = false;
                        broadcast({ type: 'STOP_LOCAL' });
                    }
                    const pos = Spicetify.Player.getProgress();
                    const dur = Spicetify.Player.getDuration();
                    broadcast({ type: 'PS', p: playing, pos, dur, ts: Date.now() });
                    if (playing) {
                        broadcast({ type: 'PLAY', uri: Spicetify.Player.data?.item?.uri || refs.current.targetUri || '', pos, ts: Date.now(), np: getTrack(currentNpAddedBy.current || undefined) });
                    } else {
                        broadcast({ type: 'PAUSE' });
                    }
                } else {
                    if (playing) {
                        // Playback that we just started ourselves in response to a host
                        // PLAY message — not the user pressing play. Accept it silently,
                        // otherwise guests without controls force-pause every host play.
                        const now = Date.now();
                        // Suppress onplaypause fired by our own programmatic seek/play after
                        // receiving a host PLAY — avoids the SYNC feedback loop.
                        if (refs.current.ignoreNextOnPP) { refs.current.ignoreNextOnPP = false; return; }
                        if (now - refs.current.remotePlayTs < 2000) return;
                        if (now - refs.current.lastSyncAppliedTs < 2000) return;
                        if (!refs.current.guestControls) {
                            // Guard against re-entrant pause loop
                            if (refs.current.forcingPause) return;
                            refs.current.forcingPause = true;
                            refs.current.ignoreNextOnPP = true; // suppress the pause event we're about to fire
                            Spicetify.Player.pause();
                            Spicetify.showNotification('🔒 Only the host can resume playback');
                            setTimeout(() => { refs.current.forcingPause = false; }, 500);
                            // Don't send SYNC here — it would cause host to reply PLAY{paused:false}
                            // which would make us try to play again → another onPP → loop.
                            // The drift interval (every 15s) will re-sync position organically.
                        } else {
                            // Guest with controls resumed — tell host our pos is in sync.
                            // Only send SYNC if we're on the right track; if on wrong track,
                            // snap back first (host PLAY reply will confirm position after snap).
                            const c = hostConn();
                            if (refs.current.targetUri) {
                                const curUri = Spicetify.Player.data?.item?.uri;
                                if (curUri && curUri !== refs.current.targetUri) {
                                    // Wrong track — snap back. Suppress the resulting events.
                                    refs.current.ignoreNextSongChange = true;
                                    refs.current.ignoreNextOnPP = true;
                                    refs.current.lastSyncAppliedTs = Date.now();
                                    Spicetify.Player.playUri(refs.current.targetUri).catch(() => {
                                        refs.current.ignoreNextSongChange = false;
                                        refs.current.ignoreNextOnPP = false;
                                    });
                                    Spicetify.showNotification('🔒 Locked to Jam');
                                } else {
                                    // Right track — request a position sync from host.
                                    if (c?.open && now - refs.current.lastSyncRequestTs > 2500) {
                                        refs.current.lastSyncRequestTs = now;
                                        c.send({ type: 'SYNC' });
                                    }
                                }
                            } else if (c?.open && now - refs.current.lastSyncRequestTs > 2500) {
                                refs.current.lastSyncRequestTs = now;
                                c.send({ type: 'SYNC' });
                            }
                        }
                    }
                }
            }); // end Promise.resolve().then — wait for Spotify's state to settle
        };
        Spicetify.Player.addEventListener('songchange', onSong);
        Spicetify.Player.addEventListener('onplaypause', onPP);
        let qi: ReturnType<typeof setInterval> | null = null;
        let driftI: ReturnType<typeof setInterval> | null = null;
        qi = refs.current.isHost ? setInterval(refreshQueue, 5000) : null;
        driftI = !refs.current.isHost ? setInterval(() => {
            const now = Date.now();
            if (activeLocalTrack.current) return;
            // Secondary safety check in case a heartbeat packet was dropped
            if (now - refs.current.remotePlayTs < 3000) return;
            if (now - refs.current.lastSyncAppliedTs < 3000) return;
            if (now - refs.current.lastSyncRequestTs < 5000) return;
            const c = hostConn();
            if (c?.open) {
                refs.current.lastSyncRequestTs = now;
                c.send({ type: 'SYNC' });
            }
        }, 6000) : null;
        return () => {
            Spicetify.Player.removeEventListener('songchange', onSong);
            Spicetify.Player.removeEventListener('onplaypause', onPP);
            if (qi) clearInterval(qi);
            if (driftI) clearInterval(driftI);
        };
    }, [connected, isHost, broadcast, refreshQueue, hostConn, playNextInJamQueue]);

    // ── Context-menu "Add to Jam" item ─────────────────────────────────────
    // Kept in its own effect (deps = [connected] only) so the item is
    // registered exactly once per session — not torn down and re-created on
    // every addToQueue/refreshQueue closure change.  The callback delegates
    // through addToQueueRef.current so it always calls the latest version.
    // ── Context-menu "Add to Jam" item ─────────────────────────────────────
    // Registers ContextMenu item so it shows up in Spotify's track 3-dots menus
    // whenever connected to a Jam.
    useEffect(() => {
        let item: any = null;
        try {
            item = new (Spicetify as any).ContextMenu.Item(
                'Add to Jam',
                (uris: string[]) => addToQueueRef.current?.(uris),
                (uris: string[]) => {
                    if (!refs.current.connected) return false;
                    if (!uris || !uris.length) return false;
                    return uris.some(u => {
                        try {
                            return (Spicetify as any).URI?.isTrack(u) || u.includes(':track:') || u.startsWith('spotify:local:');
                        } catch {
                            return u.includes(':track:') || u.startsWith('spotify:local:');
                        }
                    });
                },
                'plus-alt'
            );
            item.register();
            ctxMenuItem.current = item;
        } catch (e) {
            console.warn('[Spicetify Jam] ContextMenu.Item registration failed', e);
        }
        return () => {
            try { item?.deregister(); } catch { }
            ctxMenuItem.current = null;
        };
    }, []);

    const applyUpdate = useCallback(() => {
        if (window.Spicetify?.showNotification) {
            window.Spicetify.showNotification('✨ Reloading Spotify to apply latest update...');
        }
        setTimeout(() => {
            window.location.reload();
        }, 300);
    }, []);

    useEffect(() => {
        const hash = window.location.hash.slice(1);
        if (hash.startsWith('jam=')) { const id = hash.split('=')[1]; if (id) joinJam(id); }
    }, []);

    return (
        <Ctx.Provider value={{
            isHost, jamId, members, connected, error, nowPlaying, hostName, queue,
            guestControls, guestCreateSong, localAudioEnabled, isPlaying, progress, duration, ping, updateAvailable,
            applyUpdate,
            reconnecting, savedHostId, savedSession, resumeSession,
            chatMessages, sendChatMessage, latestChatSender, unreadChatCount, markChatRead,
            startJam, joinJam, leaveJam, addToQueue, removeFromQueue,
            addCustomTrack, addLocalFileTrack, moveInQueue, requestSync, jumpToTrack, seekTo, kickMember,
            toggleGuestControls, toggleGuestCreateSong, toggleLocalAudio, play, pause, next, prev
        } as any}>
            {children}
        </Ctx.Provider>
    );
};

export const useJam = () => { const c = useContext(Ctx); if (!c) throw new Error('useJam must be inside JamProvider'); return c; };
