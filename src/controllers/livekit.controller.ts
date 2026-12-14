import { Request, RequestHandler } from 'express';
import { randomUUID } from 'crypto';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { AccessToken, RoomServiceClient, WebhookReceiver } from 'livekit-server-sdk';
import WebSocket from 'ws';
import { FirebaseRequest } from './livekit-auth';

// Polyfill WebSocket for Node.js < 22 (required by livekit-server-sdk)
if (typeof globalThis.WebSocket === 'undefined') {
  (globalThis as any).WebSocket = WebSocket;
}

let supabase: SupabaseClient | undefined;
let roomService: RoomServiceClient | undefined;
let webhookReceiver: WebhookReceiver | undefined;

// Reset cached singletons on module load (handles nodemon hot-reload)
supabase = undefined;
roomService = undefined;
webhookReceiver = undefined;

function configuration() {
  const { LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
  if (!LIVEKIT_URL || !LIVEKIT_API_KEY || !LIVEKIT_API_SECRET || !SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error('LIVE_BACKEND_CONFIGURATION_MISSING');
  }
  return { LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY };
}

function getSupabase() {
  if (!supabase) {
    const config = configuration();
    supabase = createClient(config.SUPABASE_URL, config.SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false }
    });
  }
  return supabase;
}

function getRoomService() {
  if (!roomService) {
    const config = configuration();
    const serverUrl = config.LIVEKIT_URL.replace(/^wss:/i, 'https:').replace(/^ws:/i, 'http:');
    console.log('[LIVE] RoomService URL:', serverUrl);
    console.log('[LIVE] API Key starts with:', config.LIVEKIT_API_KEY?.slice(0, 6));
    roomService = new RoomServiceClient(serverUrl, config.LIVEKIT_API_KEY, config.LIVEKIT_API_SECRET);
  }
  return roomService;
}

function getWebhookReceiver() {
  if (!webhookReceiver) {
    const config = configuration();
    webhookReceiver = new WebhookReceiver(config.LIVEKIT_API_KEY, config.LIVEKIT_API_SECRET);
  }
  return webhookReceiver;
}

function requireUid(req: Request): string {
  const uid = (req as FirebaseRequest).firebaseUser?.uid;
  if (!uid) throw new Error('AUTHENTICATED_UID_MISSING');
  return uid;
}

async function issueToken(roomName: string, uid: string, role: 'host' | 'viewer', displayName?: string) {
  const config = configuration();
  const ttl = process.env.LIVEKIT_TOKEN_TTL_SECONDS
    ? Math.max(60, Math.min(3600, Number(process.env.LIVEKIT_TOKEN_TTL_SECONDS)))
    : 600;
  const token = new AccessToken(config.LIVEKIT_API_KEY, config.LIVEKIT_API_SECRET, {
    identity: uid,
    name: displayName || uid,
    ttl: `${ttl}s`
  });
  token.addGrant({
    roomJoin: true,
    room: roomName,
    canPublish: role === 'host',
    canSubscribe: true,
    canPublishData: false
  });
  return { token: await token.toJwt(), expiresAt: new Date(Date.now() + ttl * 1000).toISOString() };
}

function sendConfigurationError(res: any, error: unknown) {
  if (error instanceof Error && error.message === 'LIVE_BACKEND_CONFIGURATION_MISSING') {
    res.status(503).json({ error: 'LIVE service is not configured on the server' });
    return true;
  }
  return false;
}

function sessionDatabaseError(res: any, error: any) {
  console.error('[LIVE] Supabase session operation failed:', error?.code || error?.message || 'unknown error');
  res.status(503).json({ error: 'LIVE session storage is unavailable or its schema needs review' });
}

export const getActiveLiveSessions: RequestHandler = async (_req, res) => {
  try {
    const { data, error } = await getSupabase()
      .from('live_sessions')
      .select('id,stream_id,host_id,host_name,host_avatar,title,status,viewer_count,started_at')
      .eq('status', 'live')
      .order('started_at', { ascending: false });

    if (error) return sessionDatabaseError(res, error);
    res.json({ sessions: data || [] });
  } catch (error) {
    if (sendConfigurationError(res, error)) return;
    console.error('[LIVE] List failed:', error instanceof Error ? error.message : 'unknown error');
    res.status(500).json({ error: 'Unable to list LIVE sessions' });
  }
};

export const startLiveSession: RequestHandler = async (req, res) => {
  let roomName: string | undefined;
  try {
    const uid = requireUid(req);
    const displayName = String((req as FirebaseRequest).firebaseUser?.name || uid).slice(0, 80);
    const avatarUrl = String((req as FirebaseRequest).firebaseUser?.picture || '').slice(0, 2048);
    const title = typeof req.body?.title === 'string' ? req.body.title.trim().slice(0, 200) : '';
    const db = getSupabase();
    const { data: existing, error: existingError } = await db
      .from('live_sessions')
      .select('stream_id')
      .eq('host_id', uid)
      .eq('status', 'live');
    if (existingError) return sessionDatabaseError(res, existingError);
    if (existing?.length) {
      // Auto-close any stale session left open (e.g. after browser refresh/tab close)
      const endedAt = new Date().toISOString();
      await db.from('live_sessions')
        .update({ status: 'ended', ended_at: endedAt, viewer_count: 0 })
        .eq('host_id', uid)
        .eq('status', 'live');
      await Promise.all(
        existing
          .map(row => row.stream_id)
          .filter(Boolean)
          .map(oldRoom => getRoomService().deleteRoom(oldRoom).catch(() => undefined))
      );
    }

    roomName = `live_${randomUUID()}`;
    await getRoomService().createRoom({ name: roomName, emptyTimeout: 60, maxParticipants: 1000 });

    const { error: insertError } = await db.from('live_sessions').insert({
      stream_id: roomName,
      room_name: roomName,
      host_id: uid,
      host_name: displayName,
      host_avatar: avatarUrl || null,
      status: 'live',
      title: title || null
    });
    if (insertError) {
      await getRoomService().deleteRoom(roomName).catch(() => undefined);
      return sessionDatabaseError(res, insertError);
    }

    const issued = await issueToken(roomName, uid, 'host', displayName);
    res.status(201).json({
      session: { id: roomName, roomName, hostId: uid, title: title || null, status: 'live', viewerCount: 0 },
      liveKitUrl: configuration().LIVEKIT_URL,
      role: 'host',
      ...issued
    });
  } catch (error) {
    if (sendConfigurationError(res, error)) return;
    const errMsg = error instanceof Error ? error.message : String(error);
    const errStack = error instanceof Error ? error.stack : '';
    console.error('[LIVE] Start failed:', errMsg);
    console.error('[LIVE] Start error detail:', errStack || error);
    if (roomName) await getRoomService().deleteRoom(roomName).catch(() => undefined);
    res.status(500).json({ error: 'Unable to start LIVE session', detail: errMsg });
  }
};

export const joinLiveSession: RequestHandler = async (req, res) => {
  try {
    const uid = requireUid(req);
    const sessionId = String(req.params['sessionId'] || '');
    const { data: session, error } = await getSupabase()
      .from('live_sessions')
      .select('stream_id,host_id,host_name,status')
      .eq('stream_id', sessionId)
      .maybeSingle();

    if (error) return sessionDatabaseError(res, error);
    if (!session || session.status !== 'live') {
      res.status(404).json({ error: 'LIVE session not found or already ended' });
      return;
    }

    const issued = await issueToken(session.stream_id, uid, 'viewer');
    let viewerCount: number | null = null;
    try {
      const participants = await getRoomService().listParticipants(session.stream_id);
      viewerCount = participants.filter((participant: any) => participant.identity !== session.host_id).length;
    } catch {
      // A newly-created room may not have materialized at LiveKit until the host connects.
    }

    res.json({
      session: { id: session.stream_id, hostId: session.host_id, status: session.status, viewerCount },
      liveKitUrl: configuration().LIVEKIT_URL,
      role: 'viewer',
      ...issued
    });
  } catch (error) {
    if (sendConfigurationError(res, error)) return;
    console.error('[LIVE] Join failed:', error instanceof Error ? error.message : 'unknown error');
    res.status(500).json({ error: 'Unable to join LIVE session' });
  }
};

export const sendLiveComment: RequestHandler = async (req, res) => {
  try {
    const uid = requireUid(req);
    const sessionId = String(req.params['sessionId'] || '');
    const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
    if (!message || message.length > 500) {
      res.status(400).json({ error: 'Comment must be between 1 and 500 characters' });
      return;
    }

    const db = getSupabase();
    const { data: session, error: sessionError } = await db.from('live_sessions')
      .select('stream_id,status')
      .eq('stream_id', sessionId)
      .maybeSingle();
    if (sessionError) return sessionDatabaseError(res, sessionError);
    if (!session || session.status !== 'live') {
      res.status(404).json({ error: 'LIVE session not found or already ended' });
      return;
    }

    const decoded = (req as FirebaseRequest).firebaseUser!;
    const { error } = await db.from('live_comments').insert({
      stream_id: session.stream_id,
      user_id: uid,
      message,
      full_name: String(decoded.name || uid).slice(0, 80),
      avatar_url: typeof decoded.picture === 'string' ? decoded.picture.slice(0, 2048) : null
    });
    if (error) return sessionDatabaseError(res, error);
    res.status(201).json({ sent: true });
  } catch (error) {
    if (sendConfigurationError(res, error)) return;
    console.error('[LIVE] Comment failed:', error instanceof Error ? error.message : 'unknown error');
    res.status(500).json({ error: 'Unable to send LIVE comment' });
  }
};

export const endLiveSession: RequestHandler = async (req, res) => {
  try {
    const uid = requireUid(req);
    const sessionId = String(req.params['sessionId'] || '');
    const db = getSupabase();
    const { data: session, error: lookupError } = await db
      .from('live_sessions')
      .select('stream_id,host_id,status')
      .eq('stream_id', sessionId)
      .maybeSingle();

    if (lookupError) return sessionDatabaseError(res, lookupError);
    if (!session) {
      res.status(404).json({ error: 'LIVE session not found' });
      return;
    }
    if (session.host_id !== uid) {
      res.status(403).json({ error: 'Only the LIVE host can end this session' });
      return;
    }
    if (session.status === 'ended') {
      res.json({ sessionId, status: 'ended' });
      return;
    }

    const endedAt = new Date().toISOString();
    const { error: updateError } = await db.from('live_sessions')
      .update({ status: 'ended', ended_at: endedAt, viewer_count: 0 })
      .eq('stream_id', sessionId)
      .eq('host_id', uid);
    if (updateError) return sessionDatabaseError(res, updateError);

    await getRoomService().deleteRoom(session.stream_id).catch((error) => {
      console.warn('[LIVE] Room deletion deferred; session is already ended:', error?.message || 'unknown error');
    });

    res.json({ sessionId, status: 'ended', endedAt });
  } catch (error) {
    if (sendConfigurationError(res, error)) return;
    console.error('[LIVE] End failed:', error instanceof Error ? error.message : 'unknown error');
    res.status(500).json({ error: 'Unable to end LIVE session' });
  }
};

export const liveKitWebhook: RequestHandler = async (req, res) => {
  try {
    const authorization = req.header('authorization');
    const body = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    if (!authorization || !body) {
      res.status(400).json({ error: 'Invalid webhook request' });
      return;
    }

    const event: any = await getWebhookReceiver().receive(body, authorization);
    const roomName = event.room?.name;
    if (!roomName) {
      res.status(204).end();
      return;
    }

    const db = getSupabase();
    const { data: session, error } = await db.from('live_sessions')
      .select('stream_id,host_id,status')
      .eq('stream_id', roomName)
      .maybeSingle();
    if (error) return sessionDatabaseError(res, error);
    if (!session) {
      res.status(204).end();
      return;
    }

    if (event.event === 'room_finished') {
      await db.from('live_sessions')
        .update({ status: 'ended', ended_at: new Date().toISOString(), viewer_count: 0 })
        .eq('stream_id', roomName)
        .eq('status', 'live');
    } else if (event.event === 'participant_joined' || event.event === 'participant_left') {
      const participants = await getRoomService().listParticipants(roomName).catch(() => []);
      const viewerCount = participants.filter((participant: any) => participant.identity !== session.host_id).length;
      await db.from('live_sessions')
        .update({ viewer_count: viewerCount })
        .eq('stream_id', roomName)
        .eq('status', 'live');
    }

    res.status(200).json({ received: true });
  } catch (error) {
    if (sendConfigurationError(res, error)) return;
    console.warn('[LIVE] Webhook rejected:', error instanceof Error ? error.message : 'verification failed');
    res.status(401).json({ error: 'Invalid LiveKit webhook signature' });
  }
};
