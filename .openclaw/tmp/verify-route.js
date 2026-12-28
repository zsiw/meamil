  if (path === '/api/forwards/verify' && method === 'POST') {
    const body = await readBody(request);
    const email = String(body.email || '').toLowerCase().trim();
    if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(email)) return json({ error: '邮箱地址格式不正确' }, 400);
    // 「验证」按钮 = 触发验证邮件 + 复查 Cloudflare 目标地址状态（二合一，可反复点）
    const auth = await fwdCfAuth(db);
    if (!auth.token || !auth.account) {
      return json({
        ok: true,
        verified: false,
        message: '未配置 Cloudflare API Token（「域名管理 → CF设置」，需 Email Routing Addresses 权限），无法验证：请先配置 CF Token 后重试',
      });
    }
    const found = await fwdCfFindAddress(auth.token, auth.account, email);
    const cfAddr = found.addr || null;
    if (found.error) return json({ ok: true, verified: false, message: '回查 Cloudflare 失败：' + fwdCfErrHint(found.error) });
    if (cfAddr && cfAddr.verified) {
      await fwdMarkVerified(db, email);
      await logActivity(db, 'forward', '邮箱验证通过（Cloudflare 已验证）：' + email);
      return json({ ok: true, verified: true, message: 'Cloudflare 已验证，可直接添加' });
    }
    // 未验证：登记目标地址（Cloudflare 发验证邮件），用户点完链接回来再点「验证」复查
    if (!cfAddr) {
      await cfFetch(auth.token, '/accounts/' + auth.account + '/email/routing/addresses', { method: 'POST', body: { email } });
      return json({
        ok: true,
        verified: false,
        message: 'Cloudflare 验证邮件已发送到 ' + email + '：请在邮箱里点「Verify email address」链接完成验证后，回来再点一次「验证」检查',
      });
    }
    return json({
      ok: true,
      verified: false,
      message: '该邮箱在 Cloudflare 仍待验证：请点验证邮件里的链接完成验证后，回来再点一次「验证」检查（没收到邮件可稍后再点本按钮重发）',
    });
  }

