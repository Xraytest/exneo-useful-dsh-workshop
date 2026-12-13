/**
 * Minimal HTTP route helpers shared by the workbench-facing routes:
 * same-origin guard, JSON replies, and a bounded body reader. Mirrors the
 * conventions used by dsh-workbench / dsh-dual-agent owners.
 * @module dsh-orchestrator/dsh/http
 */
export function sameOrigin(req) {
    const origin = req.headers['origin'];
    if (typeof origin !== 'string' || origin === '')
        return true;
    if (origin === 'null')
        return false;
    try {
        return new URL(origin).host === req.headers['host'];
    }
    catch {
        return false;
    }
}
export function jsonOf(res) {
    return (status, value) => {
        if (res.headersSent)
            return;
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(value));
    };
}
export function readBody(req, limit = 1 << 20) {
    return new Promise((settle) => {
        const chunks = [];
        let size = 0;
        let done = false;
        const finish = (value) => {
            if (!done) {
                done = true;
                settle(value);
            }
        };
        req.on('data', (chunk) => {
            if (done)
                return;
            size += chunk.length;
            if (size > limit) {
                // 不再 destroy：提前销毁会让路由写不出 400，客户端只看到连接重置（红队 F3）。
                // 改为移除本监听并 resume 排空：内存有界，路由能把「请求体过大」正常送达。
                req.removeAllListeners('data');
                req.resume();
                finish({ ok: false, error: '请求体过大' });
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => finish({ ok: true, text: Buffer.concat(chunks).toString('utf8') }));
        req.on('error', (cause) => finish({ ok: false, error: String(cause.message) }));
    });
}
export const queryOf = (req, key) => {
    try {
        return new URL(req.url ?? '/', 'http://localhost').searchParams.get(key) ?? '';
    }
    catch {
        return '';
    }
};
