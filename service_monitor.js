'use strict';

function publicLinks(env) {
    const raw = env.RENDER_EXTERNAL_URL || env.TELEGRAM_PRODUCTION_URL;
    if (!raw) return [];
    try {
        const url = new URL(raw);
        if (url.protocol !== 'https:' || url.username || url.password) return [];
        return ['Proses • ' + url.origin + '/live', 'Kesiapan bot • ' + url.origin + '/ready'];
    } catch { return []; }
}

// This owner-only diagnostic has its own single-flight slot so a full queue or
// failed update storage cannot prevent the owner from checking service health.
module.exports = function serviceMonitor({ runner, queue, owners, databaseReady, pingStatus, env = process.env }) {
    let failed = 0, limited = 0, busy = false;
    const last = new Map();
    function loginFailure(blocked = false) {
        if (blocked) limited++;
        else failed++;
    }
    async function handle(ctx) {
        const id = String(ctx.from?.id);
        if (ctx.chat?.type !== 'private' || !owners().includes(id)) return true;
        const now = Date.now();
        if (busy || now - (last.get(id) ?? -Infinity) < 3000) return true;
        last.set(id, now);
        busy = true;
        try {
            const stats = runner.stats?.() || {};
            const jobs = queue.stats();
            const failure = runner.lastFailure();
            const lines = [
                'Monitor bot • ' + String(env.RENDER_GIT_COMMIT || 'lokal').slice(0,7),
                ...publicLinks(env),
                ...(pingStatus ? [pingStatus()] : []),
                'Telegram (' + (runner.mode || 'polling') + ') • ' + (runner.isHealthy() ? 'siap' : 'pemulihan'),
                'Database • ' + (databaseReady() ? 'siap' : 'pemulihan'),
                'Aktif ' + jobs.active + ' • antrean lokal ' + jobs.queued + ' • Telegram ' + (stats.backlog ?? '-'),
                'RAM ' + Math.round(process.memoryUsage().rss / 1048576) + ' MB • uptime ' + Math.floor(process.uptime()) + ' detik',
                'Sejak proses mulai',
                'Webhook ditolak ' + (stats.rejected ?? 0) + ' • waktu tunggu habis ' + (stats.timeouts ?? 0),
                'Login gagal ' + failed + ' • dibatasi ' + limited,
                'Gangguan terakhir • ' + (failure ? String(failure.code) + ' ' + new Date(failure.at).toISOString() : '-'),
            ];
            if (ctx.telegram?.callApi) require('./telegram_timeout')(ctx.telegram);
            await ctx.reply(lines.join('\n'), { link_preview_options:{ is_disabled:true } });
            return true;
        } catch {
            last.delete(id);
            return false;
        } finally { busy = false; }
    }
    return {
        loginFailure,
        attach(bot) {
            bot.command(['monitor','ping'], ctx => {
                const work = handle(ctx);
                runner.track?.(ctx.update, work);
                return work;
            });
        },
    };
};
