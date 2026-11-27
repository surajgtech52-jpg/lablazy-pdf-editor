const DEFAULT_CONFIG = {
    active: false,
    epoch: 'v1',
    updatedAt: 0,
    features: {
        pdfEditor: true,
        fileTransfer: true,
        bugReport: true,
        healthCheck: true
    },
    rateLimit: {
        enabled: true,
        adminMaxAttempts: 5,
        adminWindowSec: 300,
        adminLockoutSec: 900,
        loginMaxAttempts: 5,
        loginWindowSec: 300,
        loginLockoutSec: 600,
        globalRpm: 120,
        uploadRpm: 30,
        bugReportPer10Min: 5
    },
    banner: {
        enabled: false,
        level: 'info',
        text: '',
        durationSec: 0
    }
};

function clampInt(value, min, max, fallback) {
    const num = Number(value);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, Math.round(num)));
}

function mergeConfig(stored) {
    const src = stored && typeof stored === 'object' ? stored : {};
    return {
        active: Boolean(src.active),
        epoch: typeof src.epoch === 'string' && src.epoch ? src.epoch : DEFAULT_CONFIG.epoch,
        updatedAt: typeof src.updatedAt === 'number' ? src.updatedAt : 0,
        features: {
            pdfEditor: src.features?.pdfEditor !== false,
            fileTransfer: src.features?.fileTransfer !== false,
            bugReport: src.features?.bugReport !== false,
            healthCheck: src.features?.healthCheck !== false
        },
        rateLimit: {
            enabled: src.rateLimit?.enabled !== false,
            adminMaxAttempts: clampInt(src.rateLimit?.adminMaxAttempts, 1, 50, DEFAULT_CONFIG.rateLimit.adminMaxAttempts),
            adminWindowSec: clampInt(src.rateLimit?.adminWindowSec, 10, 86400, DEFAULT_CONFIG.rateLimit.adminWindowSec),
            adminLockoutSec: clampInt(src.rateLimit?.adminLockoutSec, 10, 86400, DEFAULT_CONFIG.rateLimit.adminLockoutSec),
            loginMaxAttempts: clampInt(src.rateLimit?.loginMaxAttempts, 1, 50, DEFAULT_CONFIG.rateLimit.loginMaxAttempts),
            loginWindowSec: clampInt(src.rateLimit?.loginWindowSec, 10, 86400, DEFAULT_CONFIG.rateLimit.loginWindowSec),
            loginLockoutSec: clampInt(src.rateLimit?.loginLockoutSec, 10, 86400, DEFAULT_CONFIG.rateLimit.loginLockoutSec),
            globalRpm: clampInt(src.rateLimit?.globalRpm, 0, 10000, DEFAULT_CONFIG.rateLimit.globalRpm),
            uploadRpm: clampInt(src.rateLimit?.uploadRpm, 0, 1000, DEFAULT_CONFIG.rateLimit.uploadRpm),
            bugReportPer10Min: clampInt(src.rateLimit?.bugReportPer10Min, 0, 500, DEFAULT_CONFIG.rateLimit.bugReportPer10Min)
        },
        banner: {
            enabled: Boolean(src.banner?.enabled),
            level: ['info', 'warning', 'critical'].includes(src.banner?.level) ? src.banner.level : 'info',
            text: typeof src.banner?.text === 'string' ? src.banner.text.trim().slice(0, 300) : '',
            durationSec: clampInt(src.banner?.durationSec, 0, 3600, DEFAULT_CONFIG.banner.durationSec)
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
        this.pruneBuckets();

        if (url.pathname === '/state' && request.method === 'GET') {
            return Response.json(await this.getState(), {
                headers: { 'Cache-Control': 'no-store' }
            });
        }

        if (url.pathname === '/control-state' && request.method === 'GET') {
            const config = await this.getState();
            return Response.json({ config }, {
                headers: { 'Cache-Control': 'no-store' }
            });
        }

        if (url.pathname === '/events' && request.method === 'GET') {
            return this.openEventStream(request);
        }

        if (url.pathname === '/admin-auth' && request.method === 'POST') {
            const body = await request.json().catch(() => null);
            if (!body || typeof body.ip !== 'string' || !['check', 'fail', 'success'].includes(body.action)) {
                return new Response('Invalid admin-auth request', { status: 400 });
            }
            const config = await this.getState();
            const rl = config.rateLimit;
            const key = `admin_auth:${body.ip}`;

            if (body.action === 'success') {
                this.rateBuckets.delete(key);
                return Response.json({ allowed: true });
            }

            if (!rl.enabled || rl.adminMaxAttempts <= 0) {
                return Response.json({ allowed: true, remainingAttempts: rl.adminMaxAttempts });
            }

            const result = this.checkOrRecordAuthAttempt(
                key,
                body.action === 'fail',
                rl.adminMaxAttempts,
                rl.adminWindowSec * 1000,
                rl.adminLockoutSec * 1000
            );
            return Response.json(result, { headers: { 'Cache-Control': 'no-store' } });
        }

        if (url.pathname === '/login-attempt' && request.method === 'POST') {
            const body = await request.json().catch(() => null);
            if (!body || typeof body.ip !== 'string' || !['check', 'fail', 'success'].includes(body.action)) {
                return new Response('Invalid login-attempt request', { status: 400 });
            }
            const config = await this.getState();
            const rl = config.rateLimit;
            const key = `login_auth:${body.ip}`;

            if (body.action === 'success') {
                this.rateBuckets.delete(key);
                return Response.json({ allowed: true });
            }

            if (!rl.enabled || rl.loginMaxAttempts <= 0) {
                return Response.json({ allowed: true, remainingAttempts: rl.loginMaxAttempts });
            }

            const result = this.checkOrRecordAuthAttempt(
                key,
                body.action === 'fail',
                rl.loginMaxAttempts,
                rl.loginWindowSec * 1000,
                rl.loginLockoutSec * 1000
            );
            return Response.json(result, { headers: { 'Cache-Control': 'no-store' } });
        }

        if (url.pathname === '/evaluate' && request.method === 'POST') {
            const body = await request.json().catch(() => null);
            if (!body || typeof body.ip !== 'string') {
                return new Response('Invalid evaluate request', { status: 400 });
            }
            const config = await this.getState();
            let rateLimit = { allowed: true };

            if (config.rateLimit.enabled) {
                const scope = body.scope || 'global';
                if (scope === 'upload' && config.rateLimit.uploadRpm > 0) {
                    rateLimit = this.consumeFixedWindow(
                        `upload:${body.ip}`,
                        config.rateLimit.uploadRpm,
                        60 * 1000,
                        'upload'
                    );
                } else if (scope === 'bug_report' && config.rateLimit.bugReportPer10Min > 0) {
                    rateLimit = this.consumeFixedWindow(
                        `bug_report:${body.ip}`,
                        config.rateLimit.bugReportPer10Min,
                        10 * 60 * 1000,
                        'bug_report'
                    );
                }

                if (rateLimit.allowed && config.rateLimit.globalRpm > 0) {
                    const globalCheck = this.consumeFixedWindow(
                        `global:${body.ip}`,
                        config.rateLimit.globalRpm,
                        60 * 1000,
                        'global'
                    );
                    if (!globalCheck.allowed || rateLimit.limit === undefined) {
                        rateLimit = globalCheck;
                    }
                }
            }

            return Response.json({ config, rateLimit }, {
                headers: { 'Cache-Control': 'no-store' }
            });
        }

        if (url.pathname === '/toggle' && request.method === 'POST') {
            const body = await request.json().catch(() => null);
            if (!body || typeof body.active !== 'boolean' || typeof body.clientKey !== 'string') {
                return new Response('Invalid toggle request', { status: 400 });
            }
            const currentState = await this.getState();
            if (currentState.active === body.active) {
                return Response.json(currentState, { headers: { 'Cache-Control': 'no-store' } });
            }
            const nextState = {
                ...currentState,
                active: body.active,
                epoch: crypto.randomUUID(),
                updatedAt: Date.now()
            };
            await this.state.storage.put('panic', nextState);
            await this.broadcast(nextState);
            return Response.json(nextState, { headers: { 'Cache-Control': 'no-store' } });
        }

        if (url.pathname === '/control-update' && request.method === 'POST') {
            const body = await request.json().catch(() => null);
            if (!body || typeof body.clientKey !== 'string') {
                return new Response('Invalid control-update request', { status: 400 });
            }
            const current = await this.getState();

            if (body.action === 'clear_rate_limits') {
                const cleared = this.rateBuckets.size;
                this.rateBuckets.clear();
                return Response.json({ ok: true, cleared, config: current }, { headers: { 'Cache-Control': 'no-store' } });
            }

            const patch = body.config && typeof body.config === 'object' ? body.config : {};
            const activeChanged = typeof patch.active === 'boolean' && patch.active !== current.active;
            const nextState = mergeConfig({
                ...current,
                ...patch,
                features: { ...current.features, ...(patch.features || {}) },
                rateLimit: { ...current.rateLimit, ...(patch.rateLimit || {}) },
                banner: { ...current.banner, ...(patch.banner || {}) },
                epoch: activeChanged ? crypto.randomUUID() : current.epoch,
                updatedAt: Date.now()
            });

            await this.state.storage.put('panic', nextState);
            if (activeChanged) {
                await this.broadcast(nextState);
            }
            return Response.json({ ok: true, config: nextState }, { headers: { 'Cache-Control': 'no-store' } });
        }

        return new Response('Not found', { status: 404 });
    }

    checkOrRecordAuthAttempt(key, isFail, maxAttempts, windowMs, lockoutMs) {
        const now = Date.now();
        let bucket = this.rateBuckets.get(key);
        if (!bucket || (bucket.blockedUntil && bucket.blockedUntil <= now) || (now - bucket.windowStart >= windowMs && !bucket.blockedUntil)) {
            bucket = { count: 0, windowStart: now, blockedUntil: 0 };
        }

        if (bucket.blockedUntil > now) {
            return {
                allowed: false,
                retryAfterSec: Math.max(1, Math.ceil((bucket.blockedUntil - now) / 1000)),
                remainingAttempts: 0
            };
        }

        if (isFail) {
            bucket.count += 1;
            if (bucket.count >= maxAttempts) {
                bucket.blockedUntil = now + lockoutMs;
                this.rateBuckets.set(key, bucket);
                return {
                    allowed: false,
                    retryAfterSec: Math.max(1, Math.ceil(lockoutMs / 1000)),
                    remainingAttempts: 0
                };
            }
            this.rateBuckets.set(key, bucket);
        }

        return {
            allowed: true,
            remainingAttempts: Math.max(0, maxAttempts - bucket.count)
        };
    }

    consumeFixedWindow(key, limit, windowMs, scope) {
        const now = Date.now();
        let bucket = this.rateBuckets.get(key);
        if (!bucket || now - bucket.windowStart >= windowMs) {
            bucket = { count: 0, windowStart: now, blockedUntil: 0 };
        }
        bucket.count += 1;
        this.rateBuckets.set(key, bucket);

        const remaining = Math.max(0, limit - bucket.count);
        const retryAfterSec = Math.max(1, Math.ceil((bucket.windowStart + windowMs - now) / 1000));
        if (bucket.count > limit) {
            return { allowed: false, scope, limit, remaining: 0, retryAfterSec };
        }
        return { allowed: true, scope, limit, remaining, retryAfterSec };
    }

    pruneBuckets() {
        const now = Date.now();
        if (now - this.lastPruneAt < 60 * 1000) return;
        this.lastPruneAt = now;
        const staleCutoff = 24 * 60 * 60 * 1000;
        for (const [key, bucket] of this.rateBuckets.entries()) {
            if (now - bucket.windowStart > staleCutoff && (!bucket.blockedUntil || bucket.blockedUntil <= now)) {
                this.rateBuckets.delete(key);
            }
        }
    }

    async getState() {
        const stored = await this.state.storage.get('panic');
        return mergeConfig(stored);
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
