const DEFAULT_STATE = {
    active: false,
    epoch: 'v1',
    updatedAt: 0,
    features: {
        pdfEditor: true,
        fileTransfer: true,
        bugReport: true,
        healthCheck: true
    },
    banner: {
        level: 'info',
        text: '',
        durationSec: 0
    }
};

const MAX_ATTEMPTS = 5;
const LOCKOUT_STEP_SEC = 5 * 60; // 5 minutes per 5 wrong attempts

function clampInt(value, min, max, fallback) {
    const num = Number(value);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, Math.round(num)));
}

function normalizeState(stored) {
    const src = stored && typeof stored === 'object' ? stored : {};
    return {
        active: Boolean(src.active),
        epoch: typeof src.epoch === 'string' && src.epoch ? src.epoch : DEFAULT_STATE.epoch,
        updatedAt: typeof src.updatedAt === 'number' ? src.updatedAt : 0,
        features: {
            pdfEditor: src.features?.pdfEditor !== false,
            fileTransfer: src.features?.fileTransfer !== false,
            bugReport: src.features?.bugReport !== false,
            healthCheck: src.features?.healthCheck !== false
        },
        banner: {
            level: ['info', 'warning', 'critical'].includes(src.banner?.level) ? src.banner.level : 'info',
            text: typeof src.banner?.text === 'string' ? src.banner.text.trim().slice(0, 300) : '',
            durationSec: clampInt(src.banner?.durationSec, 0, 86400, 0)
        }
    };
}

export class PanicBroadcaster {
    constructor(state) {
        this.state = state;
        this.clients = new Set();
        this.rateBuckets = new Map();
        this.lastPruneAt = 0;
    }

    async fetch(request) {
        const url = new URL(request.url);
        this.pruneRateBuckets();

        if (url.pathname === '/state' && request.method === 'GET') {
            return Response.json(await this.getState(), {
                headers: { 'Cache-Control': 'no-store' }
            });
        }

        if (url.pathname === '/events' && request.method === 'GET') {
            return this.openEventStream(request);
        }

        if (url.pathname === '/rate-limit' && request.method === 'POST') {
            const body = await request.json().catch(() => null);
            if (!body || typeof body.key !== 'string' || !['check', 'fail', 'success'].includes(body.action)) {
                return new Response('Invalid rate-limit request', { status: 400 });
            }
            return Response.json(this.handleRateLimit(body.key, body.action), {
                headers: { 'Cache-Control': 'no-store' }
            });
        }

        if (url.pathname === '/toggle' && request.method === 'POST') {
            const body = await request.json().catch(() => null);
            if (!body || typeof body !== 'object') {
                return new Response('Invalid toggle request', { status: 400 });
            }

            const currentState = await this.getState();
            const hasActive = typeof body.active === 'boolean';
            const activeChanged = hasActive && currentState.active !== body.active;

            const nextState = normalizeState({
                active: hasActive ? body.active : currentState.active,
                epoch: activeChanged ? crypto.randomUUID() : currentState.epoch,
                updatedAt: Date.now(),
                features: body.features && typeof body.features === 'object'
                    ? { ...currentState.features, ...body.features }
                    : currentState.features,
                banner: body.banner && typeof body.banner === 'object'
                    ? { ...currentState.banner, ...body.banner }
                    : currentState.banner
            });

            await this.state.storage.put('panic', nextState);
            if (activeChanged) {
                await this.broadcast(nextState);
            }
            return Response.json(nextState, { headers: { 'Cache-Control': 'no-store' } });
        }

        return new Response('Not found', { status: 404 });
    }

    handleRateLimit(key, action) {
        const now = Date.now();

        if (action === 'success') {
            this.rateBuckets.delete(key);
            return { allowed: true, remainingAttempts: MAX_ATTEMPTS, strikes: 0 };
        }

        const entry = this.rateBuckets.get(key) || {
            attempts: 0,
            strikes: 0,
            lockedUntil: 0,
            updatedAt: now
        };

        if (now < entry.lockedUntil) {
            return {
                allowed: false,
                retryAfterSec: Math.max(1, Math.ceil((entry.lockedUntil - now) / 1000)),
                strikes: entry.strikes
            };
        }

        if (action === 'check') {
            return {
                allowed: true,
                remainingAttempts: MAX_ATTEMPTS - entry.attempts,
                strikes: entry.strikes
            };
        }

        // action === 'fail'
        entry.attempts += 1;
        entry.updatedAt = now;

        if (entry.attempts >= MAX_ATTEMPTS) {
            entry.strikes += 1;
            entry.attempts = 0;
            const lockoutSec = entry.strikes * LOCKOUT_STEP_SEC;
            entry.lockedUntil = now + lockoutSec * 1000;
            this.rateBuckets.set(key, entry);
            return {
                allowed: false,
                retryAfterSec: lockoutSec,
                strikes: entry.strikes,
                justLocked: true
            };
        }

        this.rateBuckets.set(key, entry);
        return {
            allowed: true,
            remainingAttempts: MAX_ATTEMPTS - entry.attempts,
            strikes: entry.strikes
        };
    }

    pruneRateBuckets() {
        const now = Date.now();
        if (now - this.lastPruneAt < 5 * 60 * 1000) return;
        this.lastPruneAt = now;
        const maxIdleMs = 24 * 60 * 60 * 1000;
        for (const [key, entry] of this.rateBuckets.entries()) {
            if (now > entry.lockedUntil && now - entry.updatedAt > maxIdleMs) {
                this.rateBuckets.delete(key);
            }
        }
    }

    async getState() {
        const stored = await this.state.storage.get('panic');
        return normalizeState(stored);
    }

    openEventStream(request) {
        const { readable, writable } = new TransformStream();
        const writer = writable.getWriter();
        const client = { writer, closed: false };
        this.clients.add(client);

        const close = async () => {
            if (client.closed) return;
            client.closed = true;
            this.clients.delete(client);
            clearInterval(client.keepAliveTimer);
            await writer.close().catch(() => {});
        };

        client.keepAliveTimer = setInterval(() => {
            if (!client.closed) {
                writer.write(new TextEncoder().encode(': keep-alive\n\n')).catch(close);
            }
        }, 15000);

        request.signal.addEventListener('abort', close);
        writer.write(new TextEncoder().encode(': connected\n\n')).catch(close);

        return new Response(readable, {
            headers: {
                'Content-Type': 'text/event-stream; charset=utf-8',
                'Cache-Control': 'no-cache, no-store, must-revalidate',
                'Connection': 'keep-alive',
                'X-Accel-Buffering': 'no'
            }
        });
    }

    async broadcast(nextState) {
        const message = new TextEncoder().encode(
            `event: PANIC_TOGGLE\ndata: ${JSON.stringify({
                event: 'PANIC_TOGGLE',
                active: nextState.active,
                epoch: nextState.epoch
            })}\n\n`
        );
        await Promise.all([...this.clients].map(async (client) => {
            try {
                if (!client.closed) await client.writer.write(message);
            } catch {
                await client.writer.close().catch(() => {});
                client.closed = true;
                this.clients.delete(client);
                clearInterval(client.keepAliveTimer);
            }
        }));
    }
}

export default {
    async fetch() {
        return new Response('Panic broadcaster worker');
    }
};
