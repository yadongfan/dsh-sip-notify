/*
 * dsh-sip-notify vendored SIP Digest 认证工具
 *
 * 职责：为 vendored SipStack/Dialog 提供 HTTP Digest 认证的协议侧计算与签名，
 * 包括 MD5/MD5-sess 的 HA1、qop=auth/auth-int 的 response 摘要、服务端 challenge/
 * authenticate 校验，以及客户端的 signRequest/signResponse/verify-response。
 * 本文件不发起网络请求，只读写传入的请求头/响应头与认证上下文 ctx。
 *
 * 边界与不变量：nonce 由时间戳 + 服务端随机盐的摘要组成，校验时用等值比较提取
 * 签发时间，避免伪造；随机数来自 Math.random()，仅作为上游协议示例的 nonce/cnonce
 * 来源，不能当作密码学安全随机数，也不保护呼叫内容本身（媒体加密由 SRTP 负责）。
 * 本文件与上游 @vexyl.ai/sip 1.0.4 一致，未添加 dsh-sip-notify patch 改动。
 */
var crypto = require('crypto');
var util = require('util');
var stringifyUri = require('./sip').stringifyUri; 

// 去掉 Digest 参数值两端成对的引号，返回裸字符串；非字符串原样返回。
function unq(a) {
  if(a && a[0] === '"' && a[a.length-1] === '"')
    return a.substr(1, a.length - 2);
  return a;
}

// 给未加引号的字符串参数值补上双引号，供序列化 challenge/签名头使用。
function q(a) {
  if(typeof a === 'string' && a[0] !== '"')
    return ['"', a, '"'].join('');
  return a;
}

// 将字符串转小写以便不区分大小写地比较 qop/algorithm/stale。
function lowercase(a) {
  if(typeof a === 'string')
    return a.toLowerCase();
  return a;
}

// 计算以冒号连接的参数的 MD5 十六进制摘要，是 Digest 各公式的共同原语。
function kd() {
  var hash = crypto.createHash('md5');

  var a = Array.prototype.join.call(arguments, ':');
  hash.update(a);

  return hash.digest('hex');
}
exports.kd = kd;

// 生成随机的 32 位十六进制串，用作初始 nonce 或客户端 cnonce。
function rbytes() {
  return kd(Math.random().toString(), Math.random().toString());
}

// 计算 H(user:realm:password)；调用方传入预计算 hash 时可跳过密码原文。
function calculateUserRealmPasswordHash(user, realm, password) {
  return kd(unq(user), unq(realm), unq(password));
}
exports.calculateUserRealmPasswordHash = calculateUserRealmPasswordHash;

// 计算 HA1：普通 MD5 直接复用 userhash，md5-sess 再混入 nonce/cnonce。
function calculateHA1(ctx) {
  var userhash = ctx.userhash || calculateUserRealmPasswordHash(ctx.user, ctx.realm, ctx.password);
  if(ctx.algorithm === 'md5-sess') return kd(userhash, ctx.nonce, ctx.cnonce);

  return userhash; 
}
exports.calculateHA1 = calculateHA1;

// 按 qop 分支计算 Digest response：auth-int 额外混入实体摘要，auth 混入方法/URI。
function calculateDigest(ctx) {
  switch(ctx.qop) {
  case 'auth-int':
    return kd(ctx.ha1, ctx.nonce, ctx.nc, ctx.cnonce, ctx.qop, kd(ctx.method, ctx.uri, kd(ctx.entity)));
  case 'auth':
    return kd(ctx.ha1, ctx.nonce, ctx.nc, ctx.cnonce, ctx.qop, kd(ctx.method, ctx.uri));
  }

  return kd(ctx.ha1, ctx.nonce, kd(ctx.method, ctx.uri));
}
exports.calculateDigest = calculateDigest;

// 服务端挑战 nonce 的随机盐（进程内固定），用于 nonce 生成与校验。
var nonceSalt = rbytes();
// 用时间戳、服务端随机盐和可选 tag 生成可校验的 base64 nonce。
function generateNonce(tag, timestamp) {
  var ts = (timestamp || new Date()).toISOString();
  return Buffer.from([ts, kd(ts, tag, nonceSalt)].join(';'), 'ascii').toString('base64');
}
exports.generateNonce = generateNonce;

// 重新计算 nonce 的校验摘要；通过则返回签发时间 Date，否则返回 undefined。
function extractNonceTimestamp(nonce, tag) {
  var v = Buffer.from(nonce, 'base64').toString('ascii').split(';');
  if(v.length != 2)
    return;

  var ts = new Date(v[0]);

  return generateNonce(tag, ts) === nonce && ts;
}
exports.extractNonceTimestamp = extractNonceTimestamp;

// 将计数器格式化为 8 位十六进制，例如 nc=1 -> "00000001"。
function numberTo8Hex(n) {
  n = n.toString(16);
  return '00000000'.substr(n.length) + n;
}

// 从认证头列表中找出指定 realm 的 Digest challenge；未给 realm 时取第一个。
function findDigestRealm(headers, realm) {
  if(!realm) return headers && headers[0];
  return headers && headers.filter(function(x) { return x.scheme.toLowerCase() === 'digest' && unq(x.realm) === realm; })[0];
}

// 根据挑战提供的 qop 列表与客户端偏好协商 qop，找不到时抛出协商错误。
function selectQop(challenge, preference) {
  if(!challenge)
    return;

  challenge = unq(challenge).split(',');
  if(!preference)
    return challenge[0];

  if(typeof(preference) === 'string') 
    preference = preference.split(',');

  for(var i = 0; i !== preference.length; ++i)
    for(var j = 0; j !== challenge.length; ++j)
      if(challenge[j] === preference[i])
        return challenge[j];

  throw new Error('failed to negotiate protection quality');
}

// 服务端生成 401/407 的 Digest 挑战头；写入 ctx 的 nonce/qop/algorithm 并返回响应对象。
exports.challenge = function(ctx, rs) {
  ctx.proxy = rs.status === 407;

  ctx.nonce = ctx.cnonce || rbytes();
  ctx.nc = 0;
  ctx.qop = ctx.qop || 'auth,auth-int';
  ctx.algorithm = ctx.algorithm || 'md5';


  var hname = ctx.proxy ? 'proxy-authenticate' : 'www-authenticate';
  (rs.headers[hname] || (rs.headers[hname]=[])).push(
    {
      scheme: 'Digest',
      realm: q(ctx.realm),
      qop: q(ctx.qop),
      algorithm: ctx.algorithm,
      nonce: q(ctx.nonce),
      opaque: q(ctx.opaque)
    }
  );

  return rs;
}

// 服务端校验请求中的 Authorization/Proxy-Authorization 摘要，成功时同步认证上下文。
exports.authenticateRequest = function(ctx, rq, creds) {
  var response = findDigestRealm(rq.headers[ctx.proxy ? 'proxy-authorization': 'authorization'], ctx.realm);

  if(!response) return false;

  var cnonce = unq(response.cnonce);
  var uri = unq(response.uri);
  var qop = unq(lowercase(response.qop));

  ctx.nc = (ctx.nc || 0) +1;
  
  if(!ctx.ha1) {
    ctx.userhash = creds.hash || calculateUserRealmPasswordHash(creds.user, ctx.realm, creds.password);
    ctx.ha1 = ctx.userhash;
    if(ctx.algorithm === 'md5-sess')
      ctx.ha1 = kd(ctx.userhash, ctx.nonce, cnonce);
  }
  
  var digest = calculateDigest({ha1:ctx.ha1, method:rq.method, nonce:ctx.nonce, nc:numberTo8Hex(ctx.nc), cnonce:cnonce, qop:qop, uri:uri, entity:rq.content});
  if(digest === unq(response.response)) {
    ctx.cnonce = cnonce;
    ctx.uri = uri;
    ctx.qop = qop;

    return true;
  } 

  return false;
}

// 服务端在成功响应中写入 Authentication-Info，含 rspauth 供客户端校验响应。
exports.signResponse = function(ctx, rs) {
  var nc = numberTo8Hex(ctx.nc);
  rs.headers['authentication-info'] = {
    qop: ctx.qop,
    cnonce: q(ctx.cnonce),
    nc: nc,
    rspauth: q(calculateDigest({ha1:ctx.ha1, method:'', nonce:ctx.nonce, nc:nc, cnonce:ctx.cnonce, qop:ctx.qop, uri:ctx.uri, entity:rs.content}))
  };
  return rs;
}

// 客户端从 401/407 挑战刷新认证上下文：nonce、qop、HA1 与随机 cnonce。
function initClientContext(ctx, rs, creds) {
  var challenge;

  if(rs.status === 407) {
    ctx.proxy = true;
    challenge = findDigestRealm(rs.headers['proxy-authenticate'], creds.realm);
  }
  else
    challenge = findDigestRealm(rs.headers['www-authenticate'], creds.realm);

  // RFC 2617 §3.2.1 — stale=true means nonce expired but credentials are still valid
  var isStale = challenge.stale && unq(lowercase(challenge.stale)) === 'true';
  ctx.stale = isStale;

  if(ctx.nonce !== unq(challenge.nonce) || isStale) {
    ctx.nonce = unq(challenge.nonce);

    ctx.algorithm = unq(lowercase(challenge.algorithm));
    ctx.qop = selectQop(lowercase(challenge.qop), ctx.qop);

    if(ctx.qop) {
      ctx.nc = 0;
      ctx.cnonce = rbytes();
    }

    ctx.realm = unq(challenge.realm);
    ctx.user = creds.user;
    ctx.userhash = creds.hash || calculateUserRealmPasswordHash(creds.user, ctx.realm, creds.password);
    ctx.ha1 = ctx.userhash;

    if(ctx.algorithm === 'md5-sess')
      ctx.ha1 = kd(ctx.ha1, ctx.nonce, ctx.cnonce);

    // RFC 2617 §3.2.1 — domain defines protection scope
    ctx.domain = unq(challenge.domain);
 }

  ctx.opaque = unq(challenge.opaque);
}

// 客户端为请求生成 Authorization/Proxy-Authorization 头并递增 nc；有 qop 时返回 ctx。
exports.signRequest = function (ctx, rq, rs, creds) {
  ctx = ctx || {};
  if(rs)
    initClientContext(ctx, rs, creds);

  var nc = ctx.nc !== undefined ? numberTo8Hex(++ctx.nc) : undefined;

  ctx.uri = stringifyUri(rq.uri);
  
  var signature = {
    scheme: 'Digest',
    realm: q(ctx.realm),
    username: q(ctx.user),
    nonce: q(ctx.nonce), 
    uri: q(ctx.uri),
    nc: nc,
    algorithm: ctx.algorithm,
    cnonce: q(ctx.cnonce),
    qop: ctx.qop,
    opaque: q(ctx.opaque),
    response: q(calculateDigest({ha1:ctx.ha1, method:rq.method, nonce:ctx.nonce, nc:nc, cnonce:ctx.cnonce, qop:ctx.qop, uri:ctx.uri, entity:rq.content}))    
  };

  var hname = ctx.proxy ? 'proxy-authorization' : 'authorization'; 
 
  rq.headers[hname] = (rq.headers[hname] || []).filter(function(x) { return unq(x.realm) !== ctx.realm; });
  rq.headers[hname].push(signature);

  return ctx.qop ? ctx : null;
}

// 客户端校验响应中的 rspauth；一致时接受，并在 nextnonce 变化时重置 nonce/nc。
exports.authenticateResponse = function(ctx, rs) {
  var signature = rs.headers[ctx.proxy ? 'proxy-authentication-info' : 'authentication-info'];

  if(!signature) return undefined;

  var digest=calculateDigest({ha1:ctx.ha1, method:'', nonce:ctx.nonce, nc:numberTo8Hex(ctx.nc), cnonce:ctx.cnonce, qop:ctx.qop, uri:ctx.uri, entity:rs.content});
  if(digest === unq(signature.rspauth)) {
    var nextnonce = unq(signature.nextnonce);
    if(nextnonce && nextnonce !== ctx.nonce) {
      ctx.nonce = nextnonce;
      ctx.nc = 0;

      if(ctx.algorithm === 'md5-sess') 
        ctx.ha1 = kd(ctx.userhash, ctx.nonce, ctx.cnonce);
    }

    return true;
  }
 
  return false;
}

