// Anonymous guestbook for amaan-shikalgar.vercel.app, served by the same process as the chat.
//
//   GET    /api/guestbook          latest notes and how many people are reading right now
//   POST   /api/guestbook          { name, text } leaves a note (rate-limited per IP)
//   DELETE /api/guestbook/:id      hides a note; needs header x-admin-token = GUESTBOOK_ADMIN_TOKEN
//   WS     /guestbook              no login; receives "hello", "note", "removed" and "readers" events
//
// Raw IP addresses are never stored: only a salted hash, to rate-limit.

import crypto from 'crypto';
import type { IncomingMessage } from 'http';
import type { Express, Request } from 'express';
import { WebSocket } from 'ws';
import { pool } from './db';

const NAME_MAX = 24;
const TEXT_MAX = 140;
const LIST_LIMIT = 30;
const POST_GAP_MS = 60_000; // one note per minute per IP
const POSTS_PER_DAY = 5;
// Generous on purpose: phones on mobile data and office/college Wi-Fi share one public IP
// (carrier NAT), so a small cap locks out strangers. It only guards against one client opening
// hundreds of sockets; the heartbeat in index.ts clears dead ones.
const SOCKETS_PER_IP = 20;

const ADMIN_TOKEN = process.env.GUESTBOOK_ADMIN_TOKEN || '';
const SALT = process.env.JWT_SECRET || 'guestbook';

export interface Note {
    id: number;
    name: string;
    text: string;
    createdAt: number;
}

export async function initGuestbook(): Promise<void> {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS guestbook (
            id SERIAL PRIMARY KEY,
            name TEXT NOT NULL,
            text TEXT NOT NULL,
            created_at BIGINT NOT NULL,
            ip_hash TEXT NOT NULL,
            hidden BOOLEAN NOT NULL DEFAULT FALSE
        );
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_guestbook_created ON guestbook(created_at DESC);`);
}

async function latestNotes(): Promise<Note[]> {
    const { rows } = await pool.query(
        `SELECT id, name, text, created_at FROM guestbook WHERE NOT hidden ORDER BY created_at DESC LIMIT $1`,
        [LIST_LIMIT],
    );
    return rows.map((r) => ({ id: r.id, name: r.name, text: r.text, createdAt: Number(r.created_at) }));
}

// --- validation ---

const URL_LIKE = /(https?:\/\/|www\.|\b[a-z0-9-]+\.(com|net|org|io|xyz|ru|cn|info|biz|top|link|click|app|dev|me|co)\b)/i;
const CONTROL = /[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩]/g;

function clean(value: unknown, max: number): string | null {
    if (typeof value !== 'string') return null;
    const s = value.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
    if (!s || s.length > max) return null;
    return s;
}

// --- rate limiting (in memory; resets when the server restarts, which is fine for a guestbook) ---

const posts = new Map<string, number[]>();

// Render appends to X-Forwarded-For without clearing what the client sent, so its first entry can be forged
// (and a forger would get a fresh rate limit per post). Render sits behind Cloudflare, whose edge sets
// True-Client-IP / CF-Connecting-IP from the real connection, so prefer those. X-Forwarded-For stays as a
// fallback for anywhere they're missing (local runs), which is no weaker than before.
function header(req: Request | IncomingMessage, name: string): string | undefined {
    const v = req.headers[name];
    return (Array.isArray(v) ? v[0] : v)?.split(',')[0]?.trim() || undefined;
}
function ipOf(req: Request | IncomingMessage): string {
    return (
        header(req, 'true-client-ip') ??
        header(req, 'cf-connecting-ip') ??
        header(req, 'x-forwarded-for') ??
        req.socket.remoteAddress ??
        'unknown'
    );
}

function hashIp(ip: string): string {
    return crypto.createHash('sha256').update(SALT + ip).digest('hex').slice(0, 32);
}

function rateLimited(ipHash: string): string | null {
    const now = Date.now();
    const recent = (posts.get(ipHash) ?? []).filter((t) => now - t < 86_400_000);
    posts.set(ipHash, recent);
    const last = recent[recent.length - 1];
    if (last && now - last < POST_GAP_MS) return 'One note a minute, please.';
    if (recent.length >= POSTS_PER_DAY) return 'That is plenty of notes for today. Thank you!';
    return null;
}

// --- live readers ---

const readers = new Set<WebSocket>();
const socketsPerIp = new Map<string, number>();

function broadcast(event: object) {
    const data = JSON.stringify(event);
    for (const s of readers) {
        if (s.readyState === WebSocket.OPEN) s.send(data);
    }
}

function broadcastReaders() {
    broadcast({ type: 'readers', payload: { count: readers.size } });
}

export function isGuestbookRequest(req: IncomingMessage): boolean {
    return new URL(req.url ?? '', 'http://localhost').pathname === '/guestbook';
}

export async function handleGuestbookSocket(socket: WebSocket, req: IncomingMessage) {
    const ip = hashIp(ipOf(req));
    const open = socketsPerIp.get(ip) ?? 0;
    if (open >= SOCKETS_PER_IP) {
        console.warn(`Guestbook: refused a socket, ${open} already open from ip ${ip.slice(0, 8)} (${readers.size} readers total)`);
        socket.close(4029, 'Too many connections');
        return;
    }
    socketsPerIp.set(ip, open + 1);
    readers.add(socket);

    // Readers only listen; notes are posted over HTTP so they can be validated and rate-limited.
    socket.on('message', () => {});
    socket.on('close', () => {
        readers.delete(socket);
        const n = (socketsPerIp.get(ip) ?? 1) - 1;
        if (n <= 0) socketsPerIp.delete(ip);
        else socketsPerIp.set(ip, n);
        broadcastReaders();
    });

    try {
        const notes = await latestNotes();
        if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: 'hello', payload: { notes, readers: readers.size } }));
        }
    } catch (err) {
        console.error('Guestbook hello failed:', err);
    }
    broadcastReaders();
}

export function registerGuestbookRoutes(app: Express) {
    app.get('/api/guestbook', async (_req, res) => {
        try {
            res.json({ notes: await latestNotes(), readers: readers.size });
        } catch (err) {
            console.error('Guestbook list failed:', err);
            res.status(500).json({ error: 'could not load notes' });
        }
    });

    app.post('/api/guestbook', async (req, res) => {
        const name = clean(req.body?.name, NAME_MAX);
        const text = clean(req.body?.text, TEXT_MAX);
        if (!name) return res.status(400).json({ error: `Name must be 1–${NAME_MAX} characters.` });
        if (!text) return res.status(400).json({ error: `Note must be 1–${TEXT_MAX} characters.` });
        if (URL_LIKE.test(name) || URL_LIKE.test(text)) {
            return res.status(400).json({ error: 'No links, please.' });
        }

        const ipHash = hashIp(ipOf(req));
        const limited = rateLimited(ipHash);
        if (limited) return res.status(429).json({ error: limited });

        // Count the attempt before the insert, so parallel requests can't slip past the limit.
        const createdAt = Date.now();
        posts.get(ipHash)!.push(createdAt);
        try {
            const { rows } = await pool.query(
                `INSERT INTO guestbook (name, text, created_at, ip_hash) VALUES ($1, $2, $3, $4) RETURNING id`,
                [name, text, createdAt, ipHash],
            );
            const note: Note = { id: rows[0].id, name, text, createdAt };
            broadcast({ type: 'note', payload: note });
            res.status(201).json({ note });
        } catch (err) {
            console.error('Guestbook post failed:', err);
            res.status(500).json({ error: 'could not save the note' });
        }
    });

    app.delete('/api/guestbook/:id', async (req, res) => {
        const given = req.header('x-admin-token') ?? '';
        const ok =
            ADMIN_TOKEN.length > 0 &&
            given.length === ADMIN_TOKEN.length &&
            crypto.timingSafeEqual(Buffer.from(given), Buffer.from(ADMIN_TOKEN));
        if (!ok) return res.status(403).json({ error: 'forbidden' });

        const id = Number(req.params.id);
        if (!Number.isInteger(id)) return res.status(400).json({ error: 'bad id' });
        try {
            const { rowCount } = await pool.query(`UPDATE guestbook SET hidden = TRUE WHERE id = $1`, [id]);
            if (!rowCount) return res.status(404).json({ error: 'not found' });
            broadcast({ type: 'removed', payload: { id } });
            res.json({ ok: true });
        } catch (err) {
            console.error('Guestbook delete failed:', err);
            res.status(500).json({ error: 'could not remove the note' });
        }
    });
}
