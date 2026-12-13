// POST /api/contact —— 网站询盘接收，经 Resend 发信。
//
// 为什么必须放在 Cloudflare Pages Function 里，而不是页面上直接调 Resend：
// 纯静态站的 JS 是公开的，把 RESEND_API_KEY 写进前端等于把邮箱的发信权交给所有人。
// 密钥只放在 Cloudflare Pages 项目的环境变量里，浏览器拿不到。
//
// 需要的环境变量（Cloudflare Pages → Settings → Environment variables）：
//   RESEND_API_KEY   在 resend.com 生成，只存 Cloudflare，不进仓库
//   CONTACT_FROM     发件人，格式 `Qafield 网站 <admin@support.qafield.com>`
//   CONTACT_TO       收件人，admin@support.qafield.com
//   CONTACT_CC       抄送，mfchen@139.com（多个用英文逗号分隔）
// 四项缺任何一个直接 500 not_configured：宁可报错，也不要悄悄少发一份。

const RESEND_ENDPOINT = 'https://api.resend.com/emails';

function json(body, status = 200) {
    return new Response(JSON.stringify(body), {
        status,
        headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
        },
    });
}

function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export async function onRequestPost({ request, env }) {
    const contentType = request.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
        return json({ ok: false, error: 'bad_request' }, 415);
    }

    let data;
    try {
        data = await request.json();
    } catch {
        return json({ ok: false, error: 'bad_request' }, 400);
    }

    const name = String(data.name || '').trim();
    const email = String(data.email || '').trim();
    const message = String(data.message || '').trim();
    const honeypot = String(data.website || '').trim();

    // 蜜罐：真人看不见这个字段，填了就是机器人。假装成功，不给对方反馈。
    if (honeypot) return json({ ok: true });

    if (!name || !email || !message) return json({ ok: false, error: 'missing_fields' }, 400);
    if (!EMAIL_RE.test(email)) return json({ ok: false, error: 'invalid_email' }, 400);
    if (name.length > 80 || email.length > 200 || message.length > 5000) {
        return json({ ok: false, error: 'too_long' }, 400);
    }

    const { RESEND_API_KEY, CONTACT_FROM, CONTACT_TO, CONTACT_CC } = env;
    if (!RESEND_API_KEY || !CONTACT_FROM || !CONTACT_TO || !CONTACT_CC) {
        return json({ ok: false, error: 'not_configured' }, 500);
    }

    const now = new Date().toISOString();
    const ip = request.headers.get('cf-connecting-ip') || '未知';
    const ua = (request.headers.get('user-agent') || '未知').slice(0, 300);
    const page = request.headers.get('referer') || '未知';
    const subject = `网站询盘｜${name}｜${now.slice(0, 10)}`;

    const lines = [
        '来自 qafield.com 网站询盘的留言',
        '',
        `时间：${now}`,
        `姓名：${name}`,
        `邮箱：${email}`,
        `来源页面：${page}`,
        `IP：${ip}`,
        `浏览器：${ua}`,
        '',
        '留言：',
        message,
        '',
        '—— 直接回复这封邮件即可回给客户（Reply-To 已设为访客邮箱）。',
    ];
    const text = lines.join('\n');
    const html = `<div style="font-family:system-ui,-apple-system,'Segoe UI',sans-serif;font-size:15px;line-height:1.7;color:#222">
  <p style="margin:0 0 16px">来自 qafield.com 网站询盘的留言</p>
  <table cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:0 0 16px">
    <tr><td style="padding:2px 12px 2px 0;color:#666">时间</td><td>${escapeHtml(now)}</td></tr>
    <tr><td style="padding:2px 12px 2px 0;color:#666">姓名</td><td>${escapeHtml(name)}</td></tr>
    <tr><td style="padding:2px 12px 2px 0;color:#666">邮箱</td><td>${escapeHtml(email)}</td></tr>
    <tr><td style="padding:2px 12px 2px 0;color:#666">来源页面</td><td>${escapeHtml(page)}</td></tr>
    <tr><td style="padding:2px 12px 2px 0;color:#666">IP</td><td>${escapeHtml(ip)}</td></tr>
    <tr><td style="padding:2px 12px 2px 0;color:#666">浏览器</td><td style="font-size:13px;color:#555">${escapeHtml(ua)}</td></tr>
  </table>
  <div style="padding:14px 16px;background:#f6f6f6;border-radius:8px;white-space:pre-wrap">${escapeHtml(message)}</div>
  <p style="margin:16px 0 0;color:#888;font-size:13px">直接回复这封邮件即可回给客户（Reply-To 已设为访客邮箱）。</p>
</div>`;

    const cc = String(CONTACT_CC).split(',').map((s) => s.trim()).filter(Boolean);

    let res;
    try {
        res = await fetch(RESEND_ENDPOINT, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${RESEND_API_KEY}`,
                'content-type': 'application/json',
            },
            body: JSON.stringify({
                from: CONTACT_FROM,
                to: [CONTACT_TO],
                cc,
                reply_to: email,
                subject,
                text,
                html,
            }),
        });
    } catch {
        return json({ ok: false, error: 'upstream_unreachable' }, 502);
    }

    if (!res.ok) {
        // 详细原因只写日志，不回给浏览器，避免把发信配置暴露给外面。
        console.error('Resend 发送失败', res.status, await res.text().catch(() => ''));
        return json({ ok: false, error: 'send_failed' }, 502);
    }

    return json({ ok: true });
}

export async function onRequestGet() {
    return json({ ok: false, error: 'method_not_allowed' }, 405);
}
