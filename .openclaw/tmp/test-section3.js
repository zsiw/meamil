  /* ================= 3. 邮箱验证 + 邮箱转发配置（「验证」= 触发验证邮件 + 复查状态二合一） ================= */
  // ① Cloudflare 已验证 → 直接通过
  NET.cfAddr.set('ready@example.net', { verified: '2026-01-01T00:00:00Z' });
  r = await call(worker, env, '/api/forwards/verify', { method: 'POST', body: { email: 'ready@example.net' }, headers: H(cookie) });
  eq(r.body.verified, true, 'Cloudflare 已验证 → 直接通过');

  // ② 未验证 → 触发 Cloudflare 验证邮件（登记目标地址），提示点完链接回来复查
  r = await call(worker, env, '/api/forwards/verify', { method: 'POST', body: { email: 'code@example.net' }, headers: H(cookie) });
  eq(r.body.verified, false, '未验证 → verified=false');
  ok(String(r.body.message).indexOf('再点一次') > 0, '提示点完邮件链接后再点「验证」复查');
  ok(NET.cfAddr.has('code@example.net'), '已向 Cloudflare 登记目标地址（触发验证邮件）');

  // 未验证的邮箱不允许添加
  r = await call(worker, env, '/api/forwards', {
    method: 'POST',
    body: { kind: 'email', target: 'nocheck@example.net', name: '未验证', body: 'x', match_type: 'equal' },
    headers: H(cookie),
  });
  eq(r.status, 400, '未验证邮箱不允许添加');

  // ③ 用户点完 Cloudflare 验证链接 → 回来再点「验证」→ 复查通过
  NET.cfAddr.set('code@example.net', { verified: '2026-01-01T00:00:00Z' });
  r = await call(worker, env, '/api/forwards/verify', { method: 'POST', body: { email: 'code@example.net' }, headers: H(cookie) });
  eq(r.body.verified, true, '点完验证链接后复查 → 通过');

  // 验证通过后可添加
  const emailFwd = {
    kind: 'email',
    target: 'code@example.net',
    name: '转邮箱',
    body: '激活',
    match_type: '全部匹配',
    show_chars: 1000,
    valid_days: 0,
    status: 1,
  };
  r = await call(worker, env, '/api/forwards', { method: 'POST', body: emailFwd, headers: H(cookie) });
  eq(r.status, 200, '已验证邮箱可添加');
  r = await call(worker, env, '/api/forwards?q=' + encodeURIComponent('code@example.net'), { headers: H(cookie) });
  eq(r.body.items[0].match_type, 'equal', '全部匹配 → equal');

