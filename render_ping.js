'use strict';

const modes = new Map([['hemat','hemat (08.00–18.00 WITA)'], ['24h','24 jam'], ['off','nonaktif']]);
function target(raw) {
    try {
        const u = new URL(raw);
        if (u.protocol === 'https:' && /^[a-z0-9-]+\.onrender\.com$/.test(u.hostname) &&
            !u.port && !u.username && !u.password && u.pathname === '/' && !u.search && !u.hash)
            return u.origin + '/live';
    } catch { /* local execution */ }
}

module.exports = function renderPing({ db, runner, owners, env = process.env, request = global.fetch, now = Date.now }) {
    const url = target(env.RENDER_EXTERNAL_URL);
    const key = { _id: String(env.BOT_TOKEN || '').split(':')[0].replace(/\D/g, '') || 'default' };
    const collection = () => db.collection('telegram_render_ping');
    let mode, timer, controller, stopped = false, next = 0, last = '-', revision = 0;
    async function tick() {
        if (!url || stopped || controller || runner.mode === 'standby') return;
        if (!mode) {
            const version = revision;
            const saved = await collection().findOne(key, {timeoutMS:5000});
            if (version !== revision || stopped) return;
            mode = modes.has(saved?.mode) ? saved.mode : 'hemat';
        }
        const start = now();
        const hour = (new Date(start).getUTCHours() + 8) % 24;
        if (mode === 'off' || (mode === 'hemat' && (hour < 8 || hour >= 18)) || start < next) return;
        next = start + 600000;
        controller = new AbortController();
        const timeout = setTimeout(() => controller?.abort(), 15000);
        try {
            const response = await request(url, {signal:controller.signal, redirect:'error', cache:'no-store'});
            await response.body?.cancel();
            last = 'HTTP ' + response.status;
            if (response.status >= 500) next = start + 120000;
        } catch {
            last = 'gagal';
            next = start + 120000;
        } finally {
            last += ' • ' + new Date(start).toLocaleTimeString('id-ID',{timeZone:'Asia/Makassar'}) + ' WITA';
            clearTimeout(timeout);
            controller = undefined;
        }
    }
    function run() {
        return tick().catch(() => { last = 'pengaturan belum terbaca'; });
    }
    function status() {
        if (!url) return 'Ping Render • URL tidak tersedia';
        if (runner.mode === 'standby') return 'Ping Render • standby';
        return 'Ping Render • ' + (modes.get(mode) || 'memuat') + '\nPing terakhir • ' + last;
    }
    async function handle(ctx) {
        if (ctx.chat?.type !== 'private' || !owners().includes(String(ctx.from?.id))) return;
        const choice = ctx.message.text.trim().split(/\s+/)[1]?.toLowerCase();
        if (!url) return ctx.reply(status());
        if (!modes.has(choice)) return ctx.reply(status() +
            '\n/keepalive hemat\n/keepalive 24h\n/keepalive off\nDua layanan 24 jam dapat menghabiskan 750 jam satu workspace dalam sekitar 16 hari.');
        try {
            await collection().updateOne(key, { $set: {mode:choice} }, {upsert:true, timeoutMS:5000});
        } catch { return ctx.reply('Mode belum tersimpan. Coba lagi nanti.'); }
        revision++;
        mode = choice;
        if (mode === 'off') controller?.abort();
        else void run();
        return ctx.reply(status());
    }
    return {
        status, handle,
        start() {
            if (!url || timer || stopped) return;
            timer = setInterval(run, 60000);
            timer.unref();
            return run();
        },
        stop() { stopped = true; clearInterval(timer); controller?.abort(); },
    };
};
