/*
 * dsh-sip-notify vendored SIP 协议工具、传输层与事务层
 *
 * 本文件是 @vexyl.ai/sip 1.0.4 的 CommonJS 修改副本，被 lib/telephony/sip/client.js
 * 通过 createRequire 加载。职责按代码顺序分为四块：
 *   1. SIP 消息/头部/URI 文本的解析与序列化（含 Digest/Authentication-Info 头、
 *      Reason 头、compact 头展开与 AOR 参数）；
 *   2. UDP/TCP/TLS/WebSocket 传输、流式分帧与防洪泛、NAT 回复地址选择；
 *   3. DNS NAPTR/SRV/A/AAAA 解析与 IPv4/IPv6 回退；
 *   4. RFC 3261 客户端/服务端事务状态机、重传定时器、6xx 全局失败处理与顺序搜索。
 *
 * 本地补丁（均可搜索 dsh-sip-notify patch）：TLS 仅出站时可传 tlsClient 且不监听
 * 入站；makeStreamTransport().destroy() 主动销毁复用中的 TLS/TCP 流，避免重载插件后
 * 套接字占用到超时；SRTP 与多编码 SDP 构造在 stack.js，本文件不感知媒体密钥。
 *
 * 边界：本文件只按字符串/二进制处理 SIP 报文，不执行 Digest 摘要校验（在 digest.js），
 * 也不决定呼叫业务；未识别的扩展头保留原文。解析失败返回 undefined，由调用方忽略。
 */
var util = require('util');
var net = require('net');
var dns = require('dns');
var assert = require('assert');
var dgram = require('dgram');
var tls = require('tls');
var os = require('os');
var crypto = require('crypto');
var WebSocket;
try { WebSocket = require('ws'); } catch(e) {}

// 调试辅助：打印异常的 message 与栈（或 util.inspect 后的值）到 stderr。
function debug(e) {
  if(e.stack) {
    console.error(e + '\n' + e.stack);
  }
  else
    console.error(util.inspect(e));
}

// 生成 URL 安全的 base64 字符串（把 + / 替换为 - _），用于 flow token 编码。
function toBase64(s) { 
  switch(s.length % 3) {
  case 1:
    s += '  ';
    break;
  case 2:
    s += ' ';
    break;
  default:
  }

  return (Buffer.from(s)).toString('base64').replace(/\//g, '_').replace(/\+/g, '-');
}
// Actual stack code begins here
// 解析 SIP 状态行 "SIP/2.0 code reason"，把 version/status/reason 写入 m 并返回；
// 不是响应行时返回 undefined。
function parseResponse(rs, m) {
  var r = rs.match(/^SIP\/(\d+\.\d+)\s+(\d+)\s*(.*)\s*$/);

  if(r) {
    m.version = r[1];
    m.status = +r[2];
    m.reason = r[3];

    return m;
  }  
}

// 解析 SIP 请求行 "METHOD URI SIP/2.0"，写入 method/uri/version；不匹配返回 undefined。
function parseRequest(rq, m) {
  var r = rq.match(/^([\w\-.!%*_+`'~]+)\s([^\s]+)\sSIP\s*\/\s*(\d+\.\d+)/);

  if(r) {
    m.method = unescape(r[1]);
    m.uri = r[2];
    m.version = r[3];

    return m;
  }
}

// 从游标 data.i 处尝试匹配正则，并要求命中位置恰好在游标（不跳过前缀）；
// 命中时推进游标并返回匹配数组，因此同一解析器可连续读取多个头参数。
function applyRegex(regex, data) {
  regex.lastIndex = data.i;
  var r = regex.exec(data.s);

  if(r && (r.index === data.i)) {
    data.i = regex.lastIndex;
    return r;
  }
}

// 解析分号分隔的头部参数（如 tag、rport、branch）到 hdr.params，键统一小写，
// 无值参数记为 null；返回原 hdr 方便链式使用。
function parseParams(data, hdr) {
  hdr.params = hdr.params || {};

  var re = /\s*;\s*([\w\-.!%*_+`'~]+)(?:\s*=\s*([\w\-.!%*_+`'~]+|"[^"\\]*(\\.[^"\\]*)*"))?/g; 
  
  for(var r = applyRegex(re, data); r; r = applyRegex(re, data)) {
    hdr.params[r[1].toLowerCase()] = r[2] || null;
  }

  return hdr;
}

// 反复调用 parser 解析逗号分隔的多值头部（Contact/Via/Route 等），把结果追加到 h，
// 每个值共享同一个游标 data，因此 parser 负责推进 data.i。
function parseMultiHeader(parser, d, h) {
  h = h || [];

  var re = /\s*,\s*/g;
  do {
    h.push(parser(d));
  } while(d.i < d.s.length && applyRegex(re, d));

  return h;
}

// 通用单值头部解析：直接返回字符串；若同名字段此前出现则用逗号拼接。
function parseGenericHeader(d, h) {
  return h ? h + ',' + d.s : d.s;
}

// 解析地址-of-record（To/From/Contact/Refer-To）：支持 "显示名 <URI>;params" 与裸 URI，
// 去掉显示名两侧双引号并反转义，返回 { name, uri, params }。
function parseAOR(data) {
  var r = applyRegex(/((?:[^\s"<>]+(?:\s+[^\s"<>]+)*)|"[^"\\]*(?:\\.[^"\\]*)*")?\s*\<\s*([^>]*)\s*\>|((?:[^\s@"<]@)?[^\s;]+)/g, data);

  var name = r[1];
  if(name && name[0] === '"' && name[name.length-1] === '"') {
    name = name.substring(1, name.length - 1).replace(/\\(.)/g, '$1');
  }

  return parseParams(data, {name: name, uri: r[2] || r[3] || ''});
}
exports.parseAOR = parseAOR;

// 在 parseAOR 基础上把 r.uri 进一步解析成 URI 对象，供路由集/Record-Route 使用。
function parseAorWithUri(data) {
  var r = parseAOR(data);
  r.uri = parseUri(r.uri);
  return r;
}

// 解析 Via 头的一个值：版本、传输协议、主机、可选的端口与参数，端口转为数字。
function parseVia(data) {
  var r = applyRegex(/SIP\s*\/\s*(\d+\.\d+)\s*\/\s*([\S]+)\s+([\w\-\.]+|\[[0-9A-Fa-f:\.]+\])(?:\s*:\s*(\d+))?/g, data);
  return parseParams(data, {version: r[1], protocol: r[2], host: r[3], port: r[4] && +r[4]});
}

// 解析 CSeq 头 "序号 方法"，返回 { seq, method } 并把序号转为数字。
function parseCSeq(d) {
  var r = /(\d+)\s*([\S]+)/.exec(d.s);
  return { seq: +r[1], method: unescape(r[2]) };
}

// 解析 WWW-Authenticate / Proxy-Authenticate / Authorization 头：
// 第一个 token 作为 scheme，后续按 name=value 收集参数（保留引号原样）。
function parseAuthHeader(d) {
  var r1 = applyRegex(/([^\s]*)\s+/g, d);
  var a = {scheme: r1[1]};

  var r2 = applyRegex(/([^\s,"=]*)\s*=\s*([^\s,"]+|"[^"\\]*(?:\\.[^"\\]*)*")\s*/g, d);
  a[r2[1]]=r2[2];

  while(r2 = applyRegex(/,\s*([^\s,"=]*)\s*=\s*([^\s,"]+|"[^"\\]*(?:\\.[^"\\]*)*")\s*/g, d)) {
    a[r2[1]]=r2[2];
  }

  return a;
}

// 解析 Authentication-Info 头中的 name=value 列表（无 scheme 前缀），返回普通对象。
function parseAuthenticationInfoHeader(d) {
  var a = {};
  var r = applyRegex(/([^\s,"=]*)\s*=\s*([^\s,"]+|"[^"\\]*(?:\\.[^"\\]*)*")\s*/g, d);
  a[r[1]]=r[2];

  while(r = applyRegex(/,\s*([^\s,"=]*)\s*=\s*([^\s,"]+|"[^"\\]*(?:\\.[^"\\]*)*")\s*/g, d)) {
    a[r[1]]=r[2];
  }
  return a;
}

// SIP 头部压缩名到规范全名的映射，解析时统一展开以便统一访问（RFC 3261/3265 常用子集）。
var compactForm = {
  i: 'call-id',
  m: 'contact',
  e: 'contact-encoding',
  l: 'content-length',
  c: 'content-type',
  f: 'from',
  s: 'subject',
  k: 'supported',
  t: 'to',
  v: 'via'
};

// 按规范头部名分派的解析器表；contact 允许单个 '*'，路由类头返回 AOR 数组，
// CSeq/content-length 转数值，认证类头返回数组，Reason 拆为 protocol/params。
var parsers = {
  'to': parseAOR,
  'from': parseAOR,
  // Contact 头：允许 RFC 3261 的 Contact: *；否则按逗号分隔解析为 AOR 数组。
  'contact': function(v, h) {
    if(v == '*')
      return v;
    else
      return parseMultiHeader(parseAOR, v, h);
  },
  'route': parseMultiHeader.bind(0, parseAorWithUri),
  'record-route': parseMultiHeader.bind(0, parseAorWithUri),
  'path': parseMultiHeader.bind(0, parseAorWithUri),
  'cseq': parseCSeq,
  // Content-Length 是十进制八位字节数，解析阶段直接转成数字。
  'content-length': function(v) { return +v.s; },
  'via': parseMultiHeader.bind(0, parseVia),
  'www-authenticate': parseMultiHeader.bind(0, parseAuthHeader),
  'proxy-authenticate': parseMultiHeader.bind(0, parseAuthHeader),
  'authorization': parseMultiHeader.bind(0, parseAuthHeader),
  'proxy-authorization': parseMultiHeader.bind(0, parseAuthHeader),
  'authentication-info': parseAuthenticationInfoHeader,
  'refer-to': parseAOR,
  // Reason 头解析：提取协议名并把分号参数（cause 转数字、text 去引号）展开到对象。
  'reason': function(data) {
    // RFC 3326: Reason = protocol *( ";" reason-param )
    // e.g. "SIP;cause=603;text="Decline"" or "Q.850;cause=21;text="Call Rejected""
    var s = data.s;
    var parts = s.match(/^\s*([^\s;]+)/);
    var reason = {protocol: parts ? parts[1] : s};
    var re = /;\s*([\w\-.]+)\s*=\s*(?:"([^"]*)"|([^;"\s]+))/g;
    var m;
    while((m = re.exec(s)) !== null) {
      reason[m[1].toLowerCase()] = m[2] !== undefined ? m[2] : m[3];
    }
    if(reason.cause) reason.cause = +reason.cause;
    return reason;
  }
};

// 顶层 SIP 文本解析入口：按 CRLF 切分（折行续行拼在首个 CRLF 处保留）、解析起始行与
// 所有头部，返回 { method|status, uri/reason, version, headers }；格式非法返回 undefined。
function parse(data) {
  data = data.split(/\r\n(?![ \t])/);

  if(data[0] === '')
    return;

  var m = {};

  if(!(parseResponse(data[0], m) || parseRequest(data[0], m)))
    return;

  m.headers = {};

  for(var i = 1; i < data.length; ++i) {
    var r = data[i].match(/^([\S]*?)\s*:\s*([\s\S]*)$/);
    if(!r) {
      return;
    }

    var name = unescape(r[1]).toLowerCase();
    name = compactForm[name] || name;

    try {
      m.headers[name] = (parsers[name] || parseGenericHeader)({s:r[2], i:0}, m.headers[name]);
    }
    catch(e) {}
  }

  return m;
}

// 解析 SIP/SIPS URI 为对象：schema/user/password/host/port/params/headers；
// 已是对象则原样返回；格式不匹配返回 undefined。
function parseUri(s) {
  if(typeof s === 'object')
    return s;

  var re = /^(sips?):(?:([^\s>:@]+)(?::([^\s@>]+))?@)?((?:[\w\-\.]+)|(?:\[[0-9A-Fa-f:\.]+\]))(?::(\d+))?((?:;[^\s=\?>;]+(?:=[^\s?\;]+)?)*)(?:\?(([^\s&=>]+=[^\s&=>]+)(&[^\s&=>]+=[^\s&=>]+)*))?$/;

  var r = re.exec(s);

  if(r) {
    return {
      schema: r[1],
      user: r[2],
      password: r[3],
      host: r[4],
      port: +r[5],
      params: (r[6].match(/([^;=]+)(=([^;=]+))?/g) || [])
        .map(function(s) { return s.split('='); })
        .reduce(function(params, x) { params[x[0]]=x[1] || null; return params;}, {}),
      headers: ((r[7] || '').match(/[^&=]+=[^&=]+/g) || [])
        .map(function(s){ return s.split('=') })
        .reduce(function(params, x) { params[x[0]]=x[1]; return params; }, {})
    }
  }
}

exports.parseUri = parseUri;

// 返回 SIP 版本号，缺省为 '2.0'。
function stringifyVersion(v) {
  return v || '2.0';
}

// 把参数对象序列化为 ";name" 或 ";name=value" 串，值为假时不带等号（与上游一致）。
function stringifyParams(params) {
  var s = '';
  for(var n in params) {
      s += ';'+n+(params[n]?'='+params[n]:'');
  }

  return s;
}

// 把 URI 对象或原始字符串序列化为 SIP URI；对象按 schema/user/password/host/port/
// params/headers 顺序拼接，并正确处理可选部分。
function stringifyUri(uri) {
  if(typeof uri === 'string')
    return uri;

  var s = (uri.schema || 'sip') + ':';

  if(uri.user) {
    if(uri.password)
      s += uri.user + ':' + uri.password + '@';
    else
      s += uri.user + '@';
  }

  s += uri.host;

  if(uri.port)
    s += ':' + uri.port;

  if(uri.params)
    s += stringifyParams(uri.params);

  if(uri.headers) {
    var h = Object.keys(uri.headers).map(function(x){return x+'='+uri.headers[x];}).join('&');
    if(h.length)
      s += '?' + h; 
  }
  return s;
}

exports.stringifyUri = stringifyUri;

// 序列化名称地址（AOR）为 `显示名 <URI>;params`，供 To/From/Contact 等头部使用。
function stringifyAOR(aor) {
  return (aor.name || '') + ' <' + stringifyUri(aor.uri) + '>'+stringifyParams(aor.params); 
}

// 序列化认证头对象：scheme 后接以逗号连接的 name=value 列表；无 scheme 时只输出参数。
function stringifyAuthHeader(a) {
  var s = [];

  for(var n in a) {
    if(n !== 'scheme' && a[n] !== undefined) {
      s.push(n + '=' + a[n]);
    }
  }

  return a.scheme ? a.scheme + ' ' + s.join(',') : s.join(',');
}

exports.stringifyAuthHeader = stringifyAuthHeader;

// 特定头部的自定义序列化器：每个函数输出带 "Header: ...\r\n" 的一行或多行文本；
// 未列出的头部在 stringify() 中走通用字符串输出。
var stringifiers = {
  // Via 头可包含多个值，逐个输出；缺 host 的非法项跳过。
  via: function(h) {
    return h.map(function(via) {
      if(via.host) {
        return 'Via: SIP/'+stringifyVersion(via.version)+'/'+via.protocol.toUpperCase()+' '+via.host+(via.port?':'+via.port:'')+stringifyParams(via.params)+'\r\n';
      }
      else {
        return '';
      }
    }).join('');
  },
  // To 头：AOR 加 CRLF。
  to: function(h) {
    return 'To: '+stringifyAOR(h) + '\r\n';
   },
  // From 头：AOR 加 CRLF。
  from: function(h) {
    return 'From: '+stringifyAOR(h)+'\r\n';
  },
  // Contact 头：支持通配 '*'、单个或多个 AOR 值。
  contact: function(h) { 
    return 'Contact: '+ ((h !== '*' && h.length) ? h.map(stringifyAOR).join(', ') : '*') + '\r\n';
  },
  // Route 头：逐个输出路由集 AOR，空数组时省略整行。
  route: function(h) {
    return h.length ? 'Route: ' + h.map(stringifyAOR).join(', ') + '\r\n' : '';
  },
  // Record-Route 头：保留代理添加的路由集顺序。
  'record-route': function(h) {
    return h.length ? 'Record-Route: ' + h.map(stringifyAOR).join(', ') + '\r\n' : '';
  },
  // Path 头：输出登记时记录的路径 AOR，空数组时省略。
  'path': function(h) { 
    return h.length ? 'Path: ' + h.map(stringifyAOR).join(', ') + '\r\n' : '';
  },
  // CSeq 头：序号 + 方法名。
  cseq: function(cseq) { 
    return 'CSeq: '+cseq.seq+' '+cseq.method+'\r\n';
  },
  // WWW-Authenticate 头可包含多个 challenge，逐个序列化。
  'www-authenticate': function(h) { 
    return h.map(function(x) { return 'WWW-Authenticate: '+stringifyAuthHeader(x)+'\r\n'; }).join('');
  },
  // Proxy-Authenticate 头可包含多个 challenge，逐个序列化。
  'proxy-authenticate': function(h) { 
    return h.map(function(x) { return 'Proxy-Authenticate: '+stringifyAuthHeader(x)+'\r\n'; }).join('');
  },
  // Authorization 头可包含多个凭证条目，逐个序列化。
  'authorization': function(h) {
    return h.map(function(x) { return 'Authorization: ' + stringifyAuthHeader(x) + '\r\n'}).join('');
  },
  // Proxy-Authorization 头可包含多个凭证条目，逐个序列化。
  'proxy-authorization': function(h) {
    return h.map(function(x) { return 'Proxy-Authorization: ' + stringifyAuthHeader(x) + '\r\n'}).join('');; 
  },
  // Authentication-Info 头：按 name=value 形式输出摘要校验信息。
  'authentication-info': function(h) {
    return 'Authentication-Info: ' + stringifyAuthHeader(h) + '\r\n';
  },
  // Refer-To 头：目标 URI 以 AOR 形式输出。
  'refer-to': function(h) { return 'Refer-To: ' + stringifyAOR(h) + '\r\n'; },
  // Reason 头：输出协议、可选 cause 与带引号的 text。
  'reason': function(h) {
    var s = h.protocol || 'SIP';
    if(h.cause !== undefined) s += ';cause=' + h.cause;
    if(h.text) s += ';text="' + h.text + '"';
    return 'Reason: ' + s + '\r\n';
  }
};

// 把头部小写名格式化为可读的标题式名称；特殊处理标准写法 Call-ID。
function prettifyHeaderName(s) {
  if(s == 'call-id') return 'Call-ID';

  return s.replace(/\b([a-z])/g, function(a) { return a.toUpperCase(); });
}

// 序列化完整 SIP 消息为字符串：起始行按响应/请求分别输出，自动补 Content-Length
// （按字符数，上游行为），已注册 stringifier 的头部走专用序列化，其余头部直接输出原文。
function stringify(m) {
  var s;
  if(m.status) {
    s = 'SIP/' + stringifyVersion(m.version) + ' ' + m.status + ' ' + m.reason + '\r\n';
  }
  else {
    s = m.method + ' ' + stringifyUri(m.uri) + ' SIP/' + stringifyVersion(m.version) + '\r\n';
  }

  m.headers['content-length'] = (m.content || '').length;

  for(var n in m.headers) {
    if(typeof m.headers[n] !== "undefined") {
      if(typeof m.headers[n] === 'string' || !stringifiers[n]) 
        s += prettifyHeaderName(n) + ': ' + m.headers[n] + '\r\n';
      else
        s += stringifiers[n](m.headers[n], n);
    }
  }
  
  s += '\r\n';

  if(m.content)
    s += m.content;

  return s;
}

exports.stringify = stringify;

// 生成随机 SIP tag（13 位左右 base36）；用于 From/To 标识与对话匹配。
function generateTag() {
  return Math.round(Math.random() * 1e12).toString(36);
}

exports.generateTag = generateTag;

// 基于请求构造 SIP 响应：复制 Via/To/From/Call-ID/CSeq，按 RFC 在最终响应补 To-tag、
// 在 INVITE 的 1xx/2xx 复制 Contact，并允许 extension.headers/content 覆盖扩展字段。
function makeResponse(rq, status, reason, extension) {
  var to = {uri: rq.headers.to.uri, params: Object.assign({}, rq.headers.to.params)};
  if(rq.headers.to.name) to.name = rq.headers.to.name;

  // RFC 3261 §8.2.6.2 — final responses (>=200) MUST have a To-tag
  if(status >= 200 && !to.params.tag) {
    to.params.tag = generateTag();
  }

  var rs = {
    status: status,
    reason: reason || '',
    version: rq.version,
    headers: {
      via: rq.headers.via,
      to: to,
      from: rq.headers.from,
      'call-id': rq.headers['call-id'],
      cseq: rq.headers.cseq
    }
  };

  // RFC 3261 §8.2.6 — Contact header in 1xx and 2xx responses to INVITE
  if(rq.headers.contact && rq.method === 'INVITE' && status >= 100 && status < 300) {
    rs.headers.contact = rq.headers.contact;
  }

  // RFC 3261 §20.35 — Server header SHOULD be present in responses
  rs.headers.server = 'Vexyl-SIP/1.0';

  if(extension) {
    if(extension.headers) Object.keys(extension.headers).forEach(function(h) { rs.headers[h] = extension.headers[h]; });
    rs.content = extension.content;
  }

  return rs;
}

exports.makeResponse = makeResponse;

// Convenience: create 6xx global failure responses with proper Reason header (RFC 3326)
// Usage: sip.makeDeclineResponse(rq)             → 603 Decline
//        sip.makeUnwantedResponse(rq, 'spam')     → 607 Unwanted
//        sip.makeRejectedResponse(rq, 'blocked')  → 608 Rejected
// 构造 603 Decline 响应，并在 Reason 头中附带可读的拒绝文本（默认 Decline）。
exports.makeDeclineResponse = function(rq, text) {
  return makeResponse(rq, 603, 'Decline', {
    headers: { reason: {protocol: 'SIP', cause: 603, text: text || 'Decline'} }
  });
};

// 构造 607 Unwanted 响应，并在 Reason 头中附带拒绝文本（默认 Unwanted）。
exports.makeUnwantedResponse = function(rq, text) {
  return makeResponse(rq, 607, 'Unwanted', {
    headers: { reason: {protocol: 'SIP', cause: 607, text: text || 'Unwanted'} }
  });
};

// 构造 608 Rejected 响应，并在 Reason 头中附带拒绝文本（默认 Rejected）。
exports.makeRejectedResponse = function(rq, text) {
  return makeResponse(rq, 608, 'Rejected', {
    headers: { reason: {protocol: 'SIP', cause: 608, text: text || 'Rejected'} }
  });
};

// 拷贝对象/数组的浅层或深层值；用于保护 SIP 消息头不被后续修改互相污染。
function clone(o, deep) {
  if(typeof o === 'object' && o !== null) {
    var r = Array.isArray(o) ? [] : {};
    Object.keys(o).forEach(function(k) { r[k] = deep ? clone(o[k], deep): o[k]; });
    return r;
  }

  return o;
}

// 复制 SIP 消息：至少复制 headers 与 via 数组，deep=true 时递归复制所有嵌套对象。
exports.copyMessage = function(msg, deep) {
  if(deep) return clone(msg, true);

  var r = {
    uri: deep ? clone(msg.uri, deep) : msg.uri,
    method: msg.method,
    status: msg.status,
    reason: msg.reason,
    headers: clone(msg.headers, deep),
    content: msg.content
  };

  // always copy via array 
  r.headers.via = clone(msg.headers.via);

  return r;
}

// 根据传输协议返回默认 SIP 端口：TLS 为 5061，其余为 5060。
function defaultPort(proto) {
  return proto.toUpperCase() === 'TLS' ? 5061 : 5060;
}

// 创建 SIP 流式解析器：把 TCP/TLS 等持续字节流按 "\r\n\r\n" 分出消息头、按
// Content-Length 分出消息体，回调 onMessage(m, proxyInfo)；头部或体超过上限时
// 清空缓冲并触发 onFlood 以便销毁连接。支持 HAProxy PROXY v1 前缀与黏包/拆包。
function makeStreamParser(onMessage, onFlood, maxBytesHeaders, maxContentLength) {

  onFlood= onFlood || function(){};
  maxBytesHeaders= maxBytesHeaders || 60480;
  maxContentLength= maxContentLength || 604800;

  var m;
  var p; // PROXY protocol info
  var r = '';

  // 累积并尝试解析消息头阶段：检查头部洪泛、剥离可选 PROXY 行、找到空行；
  // 解析出头部后决定是继续读 Content-Length 指定的 body，还是直接处理下一条消息。
  function headers(data) {
    r += data;

    if( r.length > maxBytesHeaders ){

      r = '';

      onFlood();

      return;

    }

    // HAProxy PROXY protocol v1 support
    var pp = r.match(/^PROXY (\S+) (\S+) (\S+) (\S+) (\S+)\r\n([\S\s]*)$/);
    if(pp) {
      p = {protocol: pp[1], sourceAddress: pp[2], destinationAddress: pp[3], sourcePort: +pp[4], destinationPort: +pp[5]};
      r = pp[6];
    }

    var a = r.match(/^\s*([\S\s]*?)\r\n\r\n([\S\s]*)$/);

    if(a) {
      r = a[2];
      m = parse(a[1]);

      if(m && m.headers['content-length'] !== undefined) {

        if (m.headers['content-length'] > maxContentLength) {

          r = '';

          onFlood();

        }

        state = content;
        content('');
      }
      else
        headers('');
    }
  }

  // 累积消息体阶段：收满 Content-Length 后切出正文、回调 onMessage，
  // 再把同一数据块中剩余的字节交回头部阶段继续解析下一条 SIP 消息。
  function content(data) {
    r += data;

    if(r.length >= m.headers['content-length']) {
      m.content = r.substring(0, m.headers['content-length']);

      onMessage(m, p);

      var s = r.substring(m.headers['content-length']);
      state = headers;
      r = '';
      headers(s);
    }
  }

  var state=headers;

  return function(data) { state(data); }

}
exports.makeStreamParser = makeStreamParser;

// 一次性解析完整 SIP 消息 Buffer/字符串（用于 UDP 数据报）：由首个空行切出头部与体，
// 有 Content-Length 时按最小值截取正文，否则保留剩余全部内容；失败返回 undefined。
function parseMessage(s) {
  var r = s.toString('binary').match(/^\s*([\S\s]*?)\r\n\r\n([\S\s]*)$/);
  if(r) {
    var m = parse(r[1]);

    if(m) {
      if(m.headers['content-length']) {
        var c = Math.max(0, Math.min(m.headers['content-length'], r[2].length));
        m.content = r[2].substring(0, c);
      }
      else {
        m.content = r[2];
      }
      
      return m;
    }
  }
}
exports.parse = parseMessage;

// 校验消息的最低结构要求：必须有请求方法或合法状态码、Via 数组及首项参数、
// Call-ID/To/From/CSeq（含数字序号与方法）；不满足时调用方应丢弃该报文。
function checkMessage(msg) {
  return (msg.method || (msg.status >= 100 && msg.status <= 999)) &&
    msg.headers &&
    Array.isArray(msg.headers.via) &&
    msg.headers.via.length > 0 &&
    msg.headers.via[0].params &&
    msg.headers['call-id'] &&
    msg.headers.to &&
    msg.headers.from &&
    msg.headers.cseq &&
    typeof msg.headers.cseq === 'object' &&
    msg.headers.cseq.method &&
    typeof msg.headers.cseq.seq === 'number';
}

// 创建基于字节流的 SIP 传输（TCP/TLS）：维护远端的连接引用计数与 flow 映射，
// 用 makeStreamParser 分帧、把合法消息回调给上层，并跟踪流生命周期与超时；
// connect/createServer 由调用方提供，分别用于出站连接和监听入站连接。
function makeStreamTransport(protocol, maxBytesHeaders, maxContentLength, connect, createServer, callback, errorLog, options) {
  var remotes = Object.create(null);
  var flows = Object.create(null);
  var streams = new Set();

  // 初始化一条已建立的双向流：登记到 streams，挂载分帧与错误/超时/关闭处理器，
  // 按 remoteid 提供可多次借用（引用计数 refs）的发送句柄，并返回该句柄工厂。
  function init(stream, remote, isOutbound) {
    streams.add(stream);
    var remoteid = [remote.address, remote.port].join(),
      flowid = undefined,
      refs = 0,
      handle = null;

    // 记录“远端地址 + 本地地址/端口”对应的流，用于复用连接按 flow 找回既有会话。
    function register_flow() {
      flowid = [remoteid,stream.localAddress, stream.localPort].join();
      flows[flowid] = handle || remotes[remoteid];
    }

    // 流分帧器回调：只把通过 checkMessage 的报文交给上层，给请求补 Via received，
    // 并附带远端/本地地址信息与可选 PROXY 信息。
    var onMessage= function(m, proxy) {

      if(checkMessage(m)) {
        if(m.method) m.headers.via[0].params.received = remote.address;
        var remoteInfo = {protocol: remote.protocol, address: stream.remoteAddress, port: stream.remotePort, local: { address: stream.localAddress, port: stream.localPort}};
        if(proxy) remoteInfo.proxy = proxy;
        callback(m, remoteInfo, stream);
      }

    };

    // 分帧器判定头部/消息体超限时的防洪泛处理：记录日志并销毁当前流。
    var onFlood= function() {

      if(errorLog) errorLog("Flood attempt, destroying stream");

      stream.destroy();

    };

    stream.setEncoding('binary');
    stream.on('data', makeStreamParser( onMessage, onFlood, maxBytesHeaders, maxContentLength));
  
    stream.on('close',    function() {
      streams.delete(stream);
      if(flowid && flows[flowid] === handle) delete flows[flowid];
      // dsh-sip-notify patch: 旧连接的迟到 close 不能删掉同远端的新连接；
      // 仅当前出站连接断开时通知上层，用于让本地注册绑定失效并触发重注册。
      var wasCurrent = remotes[remoteid] === handle;
      if(wasCurrent) delete remotes[remoteid];
      if(isOutbound && wasCurrent && options && typeof options.onTransportClose === 'function') {
        try {
          options.onTransportClose({
            protocol: protocol,
            host: remote.host || remote.address,
            address: remote.address,
            port: remote.port
          });
        } catch(e) {
          if(errorLog) errorLog(e);
        }
      }
    });
    stream.on('connect',  register_flow);

    stream.on('error',    function() {});
    stream.on('end',      function() {
      if(refs !== 0) stream.emit('error', new Error('remote peer disconnected'));
      stream.destroy();
    });

    stream.on('timeout',  function() { if(refs === 0) stream.destroy(); });
    // dsh-sip-notify patch: 空闲回收时限可配置；0 表示不按空闲销毁，由 stop()/对端关闭
    // 或显式 destroy() 收尾，用于承载 REGISTER 绑定的长期出站 TLS/TCP 连接。
    var idleTimeoutMs = options && options.streamIdleTimeoutMs !== undefined
      ? Number(options.streamIdleTimeoutMs)
      : 120000;
    if(Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0) stream.setTimeout(idleTimeoutMs);
    // dsh-sip-notify patch: 长期保活的出站信号流开启 TCP keepalive，尽早发现
    // 对端静默掉线/半开连接；真正的 close 事件会再触发重注册。
    if(idleTimeoutMs === 0 && isOutbound && typeof stream.setKeepAlive === 'function') {
      stream.setKeepAlive(true, 30000);
    }
    stream.setMaxListeners(10000);
 
    // 为该远端创建/复用传输句柄：每次返回的对象增加引用计数，release() 递减，
    // 发送走当前 stream.write；底层连接断开事件会通知所有持有引用的调用方。
    handle = function(onError) {
      ++refs;
      if(onError) stream.on('error', onError);

      return {
        // 释放一次连接借用并移除本次注册的错误回调；计数归零时发出 no_reference。
        release: function() {
          if(onError) stream.removeListener('error', onError);
          if(--refs === 0) stream.emit('no_reference');
        },
        // 序列化 SIP 消息并以二进制编码写入流。
        send: function(m) {
          stream.write(stringify(m), 'binary');
        },
        protocol: protocol
      }
    };
    remotes[remoteid] = handle;

    if(stream.localPort) register_flow();

    return handle;
  }

  var server = createServer(function(stream) {
    init(stream, {protocol: protocol, address: stream.remoteAddress, port: stream.remotePort}, false);
  });

  return {
    // 出站打开连接：复用同一 remoteid 的已有流，否则建立新连接并初始化；
    // error 回调会挂到该流的 error 事件上。
    open: function(remote, error) {
      var remoteid = [remote.address, remote.port].join();

      if(remoteid in remotes) return remotes[remoteid](error);

      return init(connect(remote.port, remote.address), remote, true)(error);
    },
    // 按远端（或包含 local 的完整 flow 地址）查找已有传输句柄；找不到返回 falsy。
    get: function(address, error) {
      var c = address.local ? flows[[address.address, address.port, address.local.address, address.local.port].join()]
        : remotes[[address.address, address.port].join()];

      return c && c(error);
    },
    // 关闭监听器并主动销毁所有仍存活的流（本地补丁，防止插件重载后泄漏套接字）。
    destroy: function() {
      // dsh-sip-notify patch: do not leave reused TLS/TCP sockets alive after
      // the stack is stopped. Without this, plugin reload can hold sockets for
      // the full stream timeout.
      streams.forEach(function(stream) {
        try { stream.destroy(); } catch (e) {}
      });
      streams.clear();
      server.close();
    }
  };
}

// 创建 TLS SIP 传输：出站用 tls.connect 并支持 options.tlsClient/tls 参数；
// 本地补丁允许 tlsServer=false 时不创建入站 TLS 监听器、也不需要服务端证书。
function makeTlsTransport(options, callback) {
  var errorHandler = (options.logger && options.logger.error) || function() {};
  return makeStreamTransport(
    'TLS',
    options.maxBytesHeaders,
    options.maxContentLength,
    function(port, host, callback) {
      return tls.connect(port, host, options.tlsClient || options.tls, callback);
    },
    function(callback) {
      // dsh-sip-notify patch: outbound-only TLS must not open an inbound
      // listener. A server certificate is not required when tlsServer is false.
      if (options.tlsServer === false) {
        return {
          // 仅出站模式的空监听器桩：没有服务端套接字，因此无需注册事件。
          on: function() {},
          // 仅出站模式无需绑定本地端口，保留空实现以满足 transport 生命周期调用。
          listen: function() {},
          // 仅出站模式没有监听器可关闭，destroy() 时无操作。
          close: function() {}
        };
      }
      var server = tls.createServer(options.tls, callback);
      server.on('error', errorHandler);
      server.listen(options.tls_port || 5061, options.address);
      return server;
    },
    callback,
    errorHandler,
    options);
}

// 创建 TCP SIP 传输：出站用 net.connect，入站用 net.createServer 监听
// options.port（默认 5060）与 options.address，并复用流分帧与连接管理。
function makeTcpTransport(options, callback) {
  var errorHandler = (options.logger && options.logger.error) || function() {};
  return makeStreamTransport(
    'TCP',
    options.maxBytesHeaders,
    options.maxContentLength,
    function(port, host, callback) { return net.connect(port, host, callback); },
    function(callback) {
      var server = net.createServer(callback);
      server.on('error', errorHandler);
      server.listen(options.port || 5060, options.address);
      return server;
    },
    callback,
    errorHandler,
    options);
}

// 创建 WebSocket SIP 传输：出站按 URI 复用客户端连接并在连接建立前排队消息，
// 入站可选 ws_port 监听；本插件插件路径通常用 UDP/TCP/TLS，此分支保持上游行为。
function makeWsTransport(options, callback) {
  var flows = Object.create(null);
  var clients = Object.create(null);

  
  // 初始化一条已建立的 WebSocket：记录地址 flow、清理关闭时的映射，并按 SIP
  // 消息分帧解析后交给上层 callback（附带协议与远端/本地地址）。
  function init(ws) {
    var remote = {address: ws._socket.remoteAddress, port: ws._socket.remotePort},
        local = {address: ws._socket.address().address, port: ws._socket.address().port},
        flowid = [remote.address, remote.port, local.address, local.port].join();

    flows[flowid] = ws;

    ws.on('close', function() { delete flows[flowid]; });
    ws.on('message', function(data) {
      var msg = parseMessage(data);
      if(msg) {
        callback(msg, {protocol: 'WS', address: remote.address, port: remote.port, local: local});
      }
    });
  }

  // 按目标 URI 获取或新建 WebSocket 客户端；连接打开前的消息先进入队列，
  // 用引用计数管理多路借用，归零时关闭底层 WebSocket。
  function makeClient(uri) {
    if(clients[uri]) return clients[uri]();

    var socket = new WebSocket(uri, 'sip', {procotol: 'sip'}),
        queue = [],
        refs = 0;
    
    // 连接尚未打开时的发送行为：暂存序列化后的 SIP 文本，等 open 事件统一冲刷。
    function send_connecting(m) { queue.push(stringify(m)); }
    // 连接已打开后的发送行为：直接把消息编码为二进制写入 WebSocket。
    function send_open(m) { socket.send(Buffer.from(typeof m === 'string' ? m : stringify(m), 'binary')); }
    var send = send_connecting;

    socket.on('open', function() { 
      init(socket); 
      send = send_open;
      queue.splice(0).forEach(send);
    });

    // 借用当前 WebSocket 客户端：增加引用计数、按需挂接错误监听，
    // 返回带 send/release/protocol 的传输句柄。
    function open(onError) {
      ++refs;
      if(onError) socket.on('error', onError);
      return {
        // 借用期间发送一条 SIP 消息（连接未就绪时排队）。
        send: function(m) { send(m); },
        // 释放一次借用并移除本次的错误监听；最后一个借用者释放时终止连接。
        release: function() {
          if(onError) socket.removeListener('error', onError);
          if(--refs === 0) socket.terminate();
        },
        protocol: 'WS'
      };
    };

    return clients[uri] = open;
  }

  if(options.ws_port) {
    if(options.tls) {
      var http = require('https');
      var server = new WebSocket.Server({
          server: http.createServer(options.tls, function(rq,rs) { 
            rs.writeHead(200);
            rs.end("");
          }).listen(options.ws_port)
      });
    } 
    else {
      var server = new WebSocket.Server({port:options.ws_port});
    }

    server.on('connection',init);
  }

  // 查找与指定 flow 四元组对应的已建 WebSocket，返回可发送句柄；缺失时记错误日志。
  function get(flow) {
    var ws = flows[[flow.address, flow.port, flow.local.address, flow.local.port].join()];
    if(ws) {
      return {
        // 通过已建立的 WebSocket 发送序列化后的 SIP 消息。
        send: function(m) { ws.send(stringify(m)); },
        // 复用已有 flow 不做引用计数，释放时保持连接以便后续消息复用。
        release: function() {},
        protocol: 'WS'
      };
    } else {
        var wsErrorLog = (options && options.logger && options.logger.error) || function() {};
        wsErrorLog("Failed to get ws for target. Target/flow: " + util.inspect(flow) + " Flows: " + util.inspect(flows));
    }
  }

  // WebSocket 传输统一入口：带 local 的目标走已有 flow 查找，否则建立新的客户端连接。
  function open(target, onError) {
    if(target.local)
      return get(target); 
    else
      return makeClient('ws://'+target.host+':'+target.port)(onError);
  }

  return {
    get: open,
    open: open,
    // 关闭 WebSocket 服务器（若存在）；上游实现未逐个终止客户端，本插件不启用服务端 WS。
    destroy: function() { server.close(); }
  }
}

// 创建 UDP SIP 传输：绑定本机地址/端口接收数据报，按报文头中的 Via received/rport
// 参数或来源地址计算响应目标，返回可复用的无连接发送句柄。
function makeUdpTransport(options, callback) {
  // 收到 UDP 数据报时解析 SIP、校验结构：为请求补 Via 的 received/rport，
  // 并依据 rport、Via 端口、来源端口的优先级得到回复地址/端口后回调上层。
  function onMessage(data, rinfo) {
    var msg = parseMessage(data);

    if(msg && checkMessage(msg)) {
      if(msg.method) {
        msg.headers.via[0].params.received = rinfo.address;
        if(msg.headers.via[0].params.hasOwnProperty('rport'))
          msg.headers.via[0].params.rport = rinfo.port;
      }

      // RFC 3261 §18.2.2 / RFC 3581: determine response destination
      // 1. If rport is set (non-null), use it (symmetric NAT)
      // 2. Else use Via sent-by port
      // 3. Else use source port from rinfo
      var via = msg.headers.via[0];
      var responsePort = rinfo.port;
      if(via.params.rport && via.params.rport !== null) {
        responsePort = +via.params.rport;
      } else if(via.port) {
        responsePort = via.port;
      }

      // Response address: use received param if set, else Via sent-by host
      var responseAddress = via.params.received || rinfo.address;

      callback(msg, {protocol: 'UDP', address: responseAddress, port: responsePort, local: {address: address, port: port}});
    }
  }

  var address = options.address || '0.0.0.0';
  var port = options.port || 5060;

  var socket = dgram.createSocket(net.isIPv6(address) ? 'udp6' : 'udp4', onMessage);
  var errorHandler = (options.logger && options.logger.error) || function() {};
  socket.on('error', errorHandler);
  socket.bind(port, address);

  // 为 UDP 远端创建发送句柄：无需建连或引用计数，每次 send 都直接向 remote 地址发送。
  function open(remote, error) {
    return {
      // 序列化 SIP 消息并以原始二进制字节发送到远端 UDP 地址/端口。
      send: function(m) {
        var s = stringify(m);
        socket.send(Buffer.from(s, 'binary'), 0, s.length, remote.port, remote.address);          
      },
      protocol: 'UDP',
      // UDP 是无连接传输，没有可释放的连接资源，保留空实现供通用上层调用。
      release : function() {}
    }; 
  };
  
  return {
    open: open,
    get: open,
    // 关闭 UDP 套接字，停止收发并释放端口。
    destroy: function() { socket.close(); }
  }
}

// 创建多协议传输聚合器：按 options 启用 UDP/TCP/TLS/WS，统一 open/get/send/destroy，
// 并在发送请求时自动补 Via 主机/端口/传输协议、rport、Max-Forwards 与 User-Agent。
function makeTransport(options, callback) {
  var protocols = {};

  var callbackAndLog = callback;
  if(options.logger && options.logger.recv) {
    // 配置了 recv 日志时先记录收到的原始消息，再交给原回调，日志不改变调用约定。
    callbackAndLog = function(m, remote, stream) {
      options.logger.recv(m, remote);
      callback(m, remote, stream);
    }
  }
  
  if(options.udp === undefined || options.udp)
    protocols.UDP = makeUdpTransport(options, callbackAndLog); 
  if(options.tcp === undefined || options.tcp)
    protocols.TCP = makeTcpTransport(options, callbackAndLog);
  if(options.tls || options.tlsClient)
    protocols.TLS = makeTlsTransport(options, callbackAndLog);
  if(options.ws_port && WebSocket)
    protocols.WS = makeWsTransport(options, callbackAndLog);

  // 用 Object.create 包装底层传输句柄：拦截 send，仅在请求上补齐 Via/Max-Forwards/
  // User-Agent 等公共头部（响应原样发送），再调用具体协议对象的 send 并记录发送日志。
  function wrap(obj, target) {
    // 返回继承底层句柄的新对象，仅覆写 send：先补 Via/Max-Forwards/User-Agent 再发送。
    return Object.create(obj, {send: {value: /* 补齐请求公共头部后发送 */ function(m) {
      if(m.method) {
        var host = options.publicAddress || options.address || options.hostname || os.hostname();
        m.headers.via[0].host = net.isIPv6(host) ? '[' + host + ']' : host;
        m.headers.via[0].port = options.port || defaultPort(this.protocol);
        m.headers.via[0].protocol = this.protocol;

        if(this.protocol === 'UDP' && (!options.hasOwnProperty('rport') || options.rport)) {
          m.headers.via[0].params.rport = null;
        }

        // RFC 3261 §8.1.1.6 — Max-Forwards MUST be present in all requests
        if(m.headers['max-forwards'] === undefined) {
          m.headers['max-forwards'] = 70;
        }

        // RFC 3261 §20.35 — User-Agent SHOULD be present
        if(!m.headers['user-agent']) {
          m.headers['user-agent'] = 'Vexyl-SIP/1.0';
        }
      }
      options.logger && options.logger.send && options.logger.send(m, target);
      obj.send(m);
    }}});
  }

  return {
    // 为解析后的目标地址打开（或复用）对应协议的连接，并包装通用发送逻辑。
    open: function(target, error) {
      return wrap(protocols[target.protocol.toUpperCase()].open(target, error), target);
    },
    // 按目标 flow 查找已有连接；仅当 flow 存在时返回包装后的句柄，否则返回 falsy。
    get: function(target, error) {
      var flow = protocols[target.protocol.toUpperCase()].get(target, error);
      return flow && wrap(flow, target);
    },
    // 一次性发送消息：打开连接、发送并在 finally 中确保释放借用，避免引用计数泄漏。
    send: function(target, message) {
      var cn = this.open(target);
      try {
        cn.send(message);
      }
      finally {
        cn.release();
      }
    },
    // 先清空协议表，再逐个销毁底层传输，防止 destroy 过程中有重入发送重新建连。
    destroy: function() { 
      var protos = protocols;
      protocols = [];
      Object.keys(protos).forEach(function(key) { protos[key].destroy(); });
    },
  };
}

exports.makeTransport = makeTransport;

// 包装 DNS 解析函数为“同名查询合并”版本：同一主机名的并发查询共享一次底层解析，
// 结果返回后通知所有等待回调；用于减少并发呼叫时的重复 DNS 请求。
function makeWellBehavingResolver(resolve) {
  var outstanding = Object.create(null);
  
  return function(name, cb) {
    if(outstanding[name]) {
      outstanding[name].push(cb);
    }
    else {
      outstanding[name] = [cb];
      
      resolve(name, function() {
        var o = outstanding[name];
        delete outstanding[name];
        var args = arguments;
        o.forEach(function(x) { x.apply(null, args); });
      });
    }
  };
};

var resolveSrv = makeWellBehavingResolver(dns.resolveSrv);
var resolve4 = makeWellBehavingResolver(dns.resolve4);
var resolve6 = makeWellBehavingResolver(dns.resolve6);
var resolveNaptr = makeWellBehavingResolver(dns.resolveNaptr);

// NAPTR service to protocol mapping per RFC 3263
var naptrServices = {
  'SIP+D2T': 'tcp',
  'SIP+D2U': 'udp',
  'SIP+D2S': 'sctp',
  'SIPS+D2T': 'tls'
};

// 解析 SIP URI 的目标地址列表：直接 IP/ws 走快速路径；有显式端口时做 A/AAAA 解析；
// 否则按 RFC 3263 尝试 NAPTR，再回退到 SRV 与 A/AAAA，最终调用 action(addresses)。
function resolve(uri, action) {
  if(uri.params.transport === 'ws')
    return action([{protocol: uri.schema === 'sips' ? 'WSS' : 'WS', host: uri.host, port: uri.port || (uri.schema === 'sips' ? 443 : 80)}]);

  if(net.isIP(uri.host)) {
    var protocol = uri.params.transport || 'UDP';
    return action([{protocol: protocol, host: uri.host, address: uri.host, port: uri.port || defaultPort(protocol)}]);
  }

  // 合并 IPv4/IPv6 解析结果：优先返回任一成功族的结果，都失败才上报第一个错误。
  function resolve46(host, cb) {
    resolve4(host, function(e4, a4) {
      resolve6(host, function(e6, a6) {
        if((a4 || a6) && (a4 || a6).length)
          cb(null, (a4 || []).concat(a6 || []));
        else
          cb(e4 || e6, []);
      });
    });
  }

  if(uri.port) {
    var protocols = uri.params.transport ? [uri.params.transport] : ['UDP', 'TCP', 'TLS'];

    resolve46(uri.host, function(err, address) {
      address = (address || []).map(function(x) { return protocols.map(function(p) { return { protocol: p, host: uri.host, address: x, port: uri.port || defaultPort(p)};});})
        .reduce(function(arr,v) { return arr.concat(v); }, []);
        action(address);
    });
  }
  else {
    // Helper: resolve SRV records for given protocols (existing behavior)
    // 按协议列表查询 _sip._<proto>.<host> 的 SRV 记录，按优先级/权重排序后
    // 解析各目标为 A/AAAA；全部 SRV 查询失败时回退到主机名的 A/AAAA 与默认协议端口。
    function resolveSrvForProtocols(protocols, host, cb) {
      var n = protocols.length;
      var addresses = [];

      protocols.forEach(function(proto) {
        resolveSrv('_sip._'+proto+'.'+host, function(e, r) {
          --n;

          if(Array.isArray(r)) {
            // RFC 2782 — sort SRV by priority (ascending), then by weight
            r.sort(function(a, b) { return (a.priority - b.priority) || (b.weight - a.weight); });
            n += r.length;
            r.forEach(function(srv) {
              resolve46(srv.name, function(e, r) {
                addresses = addresses.concat((r||[]).map(function(a) { return {protocol: proto, host: uri.host, address: a, port: srv.port};}));

                if((--n)===0)
                  cb(addresses);
              });
            });
          }
          else if(0 === n) {
            if(addresses.length) {
              cb(addresses);
            }
            else {
              // all srv requests failed, fallback to A/AAAA
              resolve46(host, function(err, address) {
                address = (address || []).map(function(x) { return protocols.map(function(p) { return { protocol: p, host: uri.host, address: x, port: defaultPort(p)};});})
                  .reduce(function(arr,v) { return arr.concat(v); }, []);
                cb(address);
              });
            }
          }
        });
      });
    }

    // Helper: resolve addresses from NAPTR records per RFC 3263
    // 按 order/preference 排序 NAPTR 记录，只保留支持的 SIP 服务；flags=a 时直接解析
    // replacement 的主机地址，否则将其视为 SRV 目标；地址全部就绪后排序并回调。
    function resolveFromNaptr(naptrRecords, cb) {
      naptrRecords.sort(function(a, b) {
        return (a.order - b.order) || (a.preference - b.preference);
      });

      var sipRecords = naptrRecords.filter(function(r) {
        return naptrServices[r.service];
      });

      if(sipRecords.length === 0) {
        return cb(null);
      }

      var addresses = [];
      var pending = sipRecords.length;

      // 所有 NAPTR 记录的目标地址都解析完成后，按 NAPTR order/preference 排序并
      // 裁剪为 { protocol, address, port } 列表传给回调。
      function finalize() {
        addresses.sort(function(a, b) {
          return (a.order - b.order) || (a.preference - b.preference);
        });
        addresses = addresses.map(function(a) {
          return {protocol: a.protocol, host: uri.host, address: a.address, port: a.port};
        });
        cb(addresses);
      }

      // 解析单条 NAPTR 的 SRV 目标：对 SRV 主机的全部地址做 A/AAAA 查询，
      // 保留 NAPTR 的 order/preference 供最终排序；失败的 SRV 只减少计数不产生地址。
      function resolveSrvTarget(naptr, proto) {
        resolveSrv(naptr.replacement, function(e, srvRecords) {
          if(Array.isArray(srvRecords) && srvRecords.length > 0) {
            var srvPending = srvRecords.length;
            srvRecords.forEach(function(srv) {
              resolve46(srv.name, function(e, addrs) {
                addresses = addresses.concat((addrs||[]).map(function(a) {
                  return {protocol: proto, host: uri.host, address: a, port: srv.port, order: naptr.order, preference: naptr.preference};
                }));
                if(--srvPending === 0 && --pending === 0) finalize();
              });
            });
          } else {
            if(--pending === 0) finalize();
          }
        });
      }

      sipRecords.forEach(function(naptr) {
        var proto = naptrServices[naptr.service];
        var flags = (naptr.flags || '').toLowerCase();

        if(flags === 'a') {
          // 'a' flag: replacement is a hostname for A/AAAA lookup
          resolve46(naptr.replacement, function(e, addrs) {
            addresses = addresses.concat((addrs||[]).map(function(a) {
              return {protocol: proto, host: uri.host, address: a, port: defaultPort(proto), order: naptr.order, preference: naptr.preference};
            }));
            if(--pending === 0) finalize();
          });
        } else {
          // 's' flag or default: replacement is an SRV target
          resolveSrvTarget(naptr, proto);
        }
      });
    }

    // If transport is explicitly specified, skip NAPTR and use SRV directly
    if(uri.params.transport) {
      resolveSrvForProtocols([uri.params.transport], uri.host, action);
    }
    else {
      // RFC 3263: Try NAPTR first, then fall back to SRV
      resolveNaptr(uri.host, function(err, naptrRecords) {
        if(naptrRecords && naptrRecords.length > 0) {
          resolveFromNaptr(naptrRecords, function(addresses) {
            if(addresses && addresses.length > 0) {
              action(addresses);
            } else {
              resolveSrvForProtocols(['tcp', 'udp', 'tls'], uri.host, action);
            }
          });
        } else {
          resolveSrvForProtocols(['tcp', 'udp', 'tls'], uri.host, action);
        }
      });
    }
  }
}

exports.resolve = resolve;

//transaction layer
// 生成 RFC 3261 事务分支标识符 "z9hG4bK" + 12 字节随机十六进制，保证每个新事务唯一。
function generateBranch() {
  return 'z9hG4bK' + crypto.randomBytes(12).toString('hex');
}

exports.generateBranch = generateBranch;

// 创建极简状态机：enter(newState, ...args) 先调用旧状态 leave 再调用新状态 enter，
// signal(event, ...args) 把事件转发给当前状态上的同名处理器；找不到处理器时静默忽略。
function makeSM() {
  var state;

  return {
    // 切换当前状态：调用旧状态的 leave、替换状态，再以剩余参数调用新状态的 enter。
    enter: function(newstate) {
      if(state && state.leave)
        state.leave();
      
      state = newstate;
      Array.prototype.shift.apply(arguments);
      if(state.enter) 
        state.enter.apply(this, arguments);
    },
    // 把事件名与参数分发给当前状态对象上的同名方法（如 message/send/timerE）。
    signal: function(s) {
      if(state && state[s]) 
        state[Array.prototype.shift.apply(arguments)].apply(state, arguments);
    }
  };
}

// 创建 INVITE 服务端事务状态机（proceeding -> completed/accepted -> confirmed/terminated）：
// 负责重传非可靠传输上的最终响应、吸收重复请求/ACK，并在超时或 cleanup 时释放资源。
function createInviteServerTransaction(transport, cleanup) {
  var sm = makeSM();
  var rs;
    
  var proceeding = {
    // proceeding 阶段收到重传请求时，若已有临时响应则重新发送它，等待应用层产生最终响应。
    message: function() { 
      if(rs) transport(rs);
    },
    // 应用层发送响应：记录最后一次响应，>=300 进入 completed，>=200 进入 accepted，
    // 然后交给底层传输发送；后续重传由对应状态处理。
    send: function(message) {
      rs = message;

      if(message.status >= 300)
        sm.enter(completed);
      else if(message.status >= 200)
        sm.enter(accepted);
      
      transport(rs);
    }
  }

  var g, h;
  var completed = {
    // 非 2xx 最终响应后启动指数退避重传（500ms 起逐次翻倍）与 32s 总超时，
    // 防止不可靠传输对端没收到最终响应而一直等待。
    enter: function () {
      g = setTimeout(function retry(t) { 
        g = setTimeout(retry, t*2, t*2);
        transport(rs)
      }, 500, 500);
      h = setTimeout(sm.enter.bind(sm, terminated), 32000);
    },
    // 离开 completed 状态时清除上述重传/超时定时器，避免进入终态后继续发包。
    leave: function() {
      clearTimeout(g);
      clearTimeout(h);
    },
    // completed 阶段收到 ACK 则进入 confirmed 并等待 Timer I；其他重传请求重发最后一次响应。
    message: function(m) {
      if(m.method === 'ACK')
        sm.enter(confirmed)
      else
        transport(rs);
    }
  }
 
  var timer_i; 
  var confirmed = {
    // 收到 ACK 后启动 5s Timer I，到期进入 terminated 以便上层清理服务端事务。
    enter: function() { timer_i = setTimeout(sm.enter.bind(sm, terminated), 5000);},
    // 离开 confirmed 时取消 Timer I。
    leave: function() { clearTimeout(timer_i); }
  };

  var l;
  var accepted = {
    // 2xx 响应后启动 32s Timer L，等待可能的 ACK 重传，到期终止事务。
    enter: function() { l = setTimeout(sm.enter.bind(sm, terminated), 32000);},
    // 离开 accepted 时取消 Timer L。
    leave: function() { clearTimeout(l); },
    // INVITE 被接受后应用层仍可重发 2xx（例如回应重传入站 ACK），这里更新响应并发送。
    send: function(m) { 
      rs = m;
      transport(rs);
    }  
  };

  var terminated = {enter: cleanup};
  
  sm.enter(proceeding);

  // 对外暴露 send/message 分发与立即终止的 shutdown（供栈卸载/清理使用）。
  return {
    send: sm.signal.bind(sm, 'send'),
    message: sm.signal.bind(sm,'message'),
    shutdown: /* 立即终止 INVITE 服务端事务，清理定时器并释放连接 */ function() { sm.enter(terminated); }
  };
}

// 创建非 INVITE 的服务端事务状态机（trying -> completed -> terminated）：
// 发送最终响应后缓存，以吸收 32s Timer J 内的重传请求，超时清理。
function createServerTransaction(transport, cleanup) {
  var sm = makeSM();
  var rs;

  var trying = {
    // trying 阶段收到重复请求时，若尚未发送响应就重发已缓存响应（通常为 1xx）。
    message: function() { if(rs) transport(rs); },
    // 发送响应并缓存：状态码 >=200 即进入 completed，否则仍留在 trying。
    send: function(m) {
      rs = m;
      transport(m);
      if(m.status >= 200) sm.enter(completed);
    }
  };

  // RFC 3261 §17.2.2 — Timer J absorbs retransmitted requests for 32s after final response
  var j;
  var completed = {
    // completed 阶段对任何重传请求重发最后一次响应，不再交给应用层重复处理。
    message: function() { transport(rs); },
    // 进入 completed 时启动 32s Timer J，到期自动终止。
    enter: function() {
      j = setTimeout(function() { sm.enter(terminated); }, 32000);
    },
    // 提前离开 completed 时清除 Timer J，避免卸载后定时器仍触发。
    leave: function() { clearTimeout(j); }
  };

  var terminated = {enter: cleanup};

  sm.enter(trying);

  // 对外暴露 send/message 与强制终止入口。
  return {
    send: sm.signal.bind(sm, 'send'),
    message: sm.signal.bind(sm, 'message'),
    shutdown: /* 立即终止服务端事务并触发 cleanup */ function() { sm.enter(terminated); }
  };
}

// 创建 INVITE 客户端事务状态机（calling -> proceeding -> accepted/completed -> terminated）：
// 负责不可靠传输上的 INVITE 重传（Timer A 指数退避）、超时（Timer B）、proceeding
// 阶段定时（ringTimeLimit）以及对 2xx 的 ACK 与重传 2xx 的吸收。
function createInviteClientTransaction(rq, transport, tu, cleanup, options) {
  options = options || {};
  var sm = makeSM();

  var timerA = options.timerA || 500;   // initial retransmit interval
  var timerB = options.timerB || 32000; // transaction timeout

  var a, b;
  var calling = {
    // calling 初始状态：立即发出 INVITE；UDP 上启动 Timer A 重传，所有传输都启动
    // Timer B 超时（超时向上层上报本地生成的 408 并终止事务）。
    enter: function() {
      transport(rq);

      if(!transport.reliable) {
        a = setTimeout(function resend(t) {
          transport(rq);
          a = setTimeout(resend, t*2, t*2);
        }, timerA, timerA);
      }

      b = setTimeout(function() {
        tu(makeResponse(rq, 408));
        sm.enter(terminated);
      }, timerB);
    },
    // 离开 calling 时清除重传与超时定时器，防止状态变化后重复发送或误超时。
    leave: function() {
      clearTimeout(a);
      clearTimeout(b);
    },
    // calling 阶段收到临时/最终响应：先交给上层；<200 进入 proceeding，
    // 2xx 进入 accepted（由上层发 ACK），>=300 进入 completed（发 ACK 并吸收重传）。
    message: function(message) {
      tu(message);

      if(message.status < 200)
        sm.enter(proceeding);
      else if(message.status < 300) 
         sm.enter(accepted);
      else
        sm.enter(completed, message);
    }
  };

  var ringTimeLimit;
  var proceeding = {
    // proceeding 阶段启动 ringTimeLimit（默认 600000ms，0 禁用），超时上报 408 并终止；
    // 该计时器防止对端一直回 1xx 而事务永久悬挂。
    enter: function() {
      if(options.ringTimeLimit !== 0) {
        ringTimeLimit = setTimeout(function() {
          tu(makeResponse(rq, 408));
          sm.enter(terminated);
        }, options.ringTimeLimit || 600000);
      }
    },
    // 离开 proceeding 时清除 ringTimeLimit 定时器。
    leave: function() {
      clearTimeout(ringTimeLimit);
    },
    // proceeding 阶段收到 2xx 进入 accepted，收到 >=300 进入 completed 并附带响应；
    // 1xx 临时响应只转发上层。
    message: function(message) {
      tu(message);

      if(message.status >= 300)
        sm.enter(completed, message);
      else if(message.status >= 200)
        sm.enter(accepted);
    }
  };

  var ack = {
    method: 'ACK',
    uri: rq.uri,
    headers: {
      from: rq.headers.from,
      cseq: {method: 'ACK', seq: rq.headers.cseq.seq},
      'call-id': rq.headers['call-id'],
      via: [rq.headers.via[0]],
      'max-forwards': (options && options['max-forwards']) || 70 
    }
  };

  var d;
  var completed = {
    // 进入 completed 后发送 ACK（使用该非 2xx 最终响应的 To 头）并启动 32s Timer D，
    // 期间吸收重传的最终响应，避免对端未收到 ACK 时反复重发。
    enter: function(rs) {
      ack.headers.to=rs.headers.to;
      transport(ack);
      d = setTimeout(sm.enter.bind(sm, terminated), 32000);
    },
    // 离开 completed 时清除 Timer D。
    leave: function() { clearTimeout(d); },
    // completed 阶段收到外部重传的非 2xx 响应时重发 ACK；内部生成的响应不发 ACK。
    message: function(message, remote) {
      if(remote) transport(ack);  // we don't want to ack internally generated messages
    }
  };

  var timer_m;
  var accepted = {
    // accepted 阶段启动 32s Timer M，到期终止事务。
    enter: function() {
      timer_m = setTimeout(function() { sm.enter(terminated); }, 32000);
    },
    // 离开 accepted 时清除 Timer M。
    leave: function() { clearTimeout(timer_m); },
    // accepted 阶段只把重传的 2xx 交给上层（由上层重发 ACK），忽略其他响应。
    message: function(m) {
      if(m.status >= 200 && m.status <= 299)
        tu(m);
    }
  };

  var terminated = {enter: cleanup};
 
  process.nextTick(function(){ sm.enter(calling); });
 
  return {
    // 事务句柄：message 把入站响应交给状态机，shutdown() 立即终止并触发 cleanup。
    message: sm.signal.bind(sm, 'message'),
    shutdown: /* 立即终止 INVITE 客户端事务，释放重传/超时定时器与连接 */ function() { sm.enter(terminated); },
    // #155: Allow caller to force a shorter timeout after CANCEL (default 32s)
    // CANCEL 发出后缩短等待最终响应的 ringTimeLimit；超时后上报 487 Request Terminated
    // 并终止事务，避免已取消呼叫仍悬挂到默认的 10 分钟。
    cancelSent: function() {
      if(ringTimeLimit) {
        clearTimeout(ringTimeLimit);
        ringTimeLimit = setTimeout(function() {
          tu(makeResponse(rq, 487, 'Request Terminated'));
          sm.enter(terminated);
        }, options.cancelTimeout || 32000);
      }
    }
  };
}

// 创建非 INVITE 的客户端事务状态机（trying -> proceeding -> completed -> terminated）：
// 在不可靠传输上按 Timer E/F 重传 INVITE 以外的请求（如 REGISTER/OPTIONS/BYE），
// 临时响应进入 proceeding，最终响应进入 completed 并等待 5s Timer K 后清理。
function createClientTransaction(rq, transport, tu, cleanup, options) {
  options = options || {};
  assert.ok(rq.method !== 'INVITE');

  var sm = makeSM();
  
  var e, f;
  var trying = {
    // trying 初始状态：发送请求；非可靠传输上启动 Timer E 指数退避重传并启动 Timer F 超时。
    enter: function() { 
      transport(rq);
      if(!transport.reliable)
        e = setTimeout(function() { sm.signal('timerE', 500); }, 500);
      f = setTimeout(function() { sm.signal('timerF'); }, 32000);
    },
    // 离开 trying 时清除 Timer E/F。
    leave: function() {
      clearTimeout(e);
      clearTimeout(f);
    },
    // trying 阶段收到临时响应进入 proceeding，收到最终响应进入 completed，均先转发上层。
    message: function(message, remote) {
      if(message.status >= 200)
        sm.enter(completed);
      else
        sm.enter(proceeding);
      tu(message);
    },
    // Timer E 触发：重发请求并安排两倍间隔的下一轮重传。
    timerE: function(t) {
      transport(rq);
      e = setTimeout(function() { sm.signal('timerE', t*2); }, t*2);
    },
    // Timer F 到期：向上层上报本地生成 408 并终止事务。
    timerF: function() {
      tu(makeResponse(rq, 408));
      sm.enter(terminated);
    }
  };

  var ringTimeLimit;
  var proceeding = {
    // proceeding 阶段启动 ringTimeLimit（默认 600000ms，0 禁用），防止无限等待最终响应。
    enter: function() {
      if(options.ringTimeLimit !== 0) {
        ringTimeLimit = setTimeout(function() {
          tu(makeResponse(rq, 408));
          sm.enter(terminated);
        }, options.ringTimeLimit || 600000);
      }
    },
    // 离开 proceeding 时清除 ringTimeLimit 定时器。
    leave : function() {
      clearTimeout(ringTimeLimit);
    },
    // proceeding 阶段收到最终响应（>=200）进入 completed，并把响应原样转发上层。
    message: function(message, remote) {
      if(message.status >= 200)
        sm.enter(completed);
      tu(message);
    }
  };

  var k;
  var completed = {
    // completed 阶段启动 5s Timer K，之后终止事务并释放连接引用，期间吸收重传响应。
    enter: function() { k = setTimeout(function() { sm.enter(terminated); }, 5000); },
    // 离开 completed 时清除 Timer K。
    leave: function() { clearTimeout(k); }
  };

  var terminated = {enter: cleanup};

  process.nextTick(function() { sm.enter(trying); });

  // 事务句柄：只暴露入站 message 事件与立即终止的 shutdown。
  return {
    message: sm.signal.bind(sm, 'message'),
    shutdown: /* 立即终止客户端事务，释放 Timer E/F、Timer K 与连接 */ function() { sm.enter(terminated); }
  };
}

// 生成事务键：CSeq 方法 + Call-ID + 顶层 Via branch；ACK 归属其确认的 INVITE 事务，
// 因此用 INVITE 作为方法部分，使 ACK 能命中同一服务端/客户端事务。
function makeTransactionId(m) {
  if(m.method === 'ACK')
    return ['INVITE', m.headers['call-id'], m.headers.via[0].params.branch].join();
  return [m.headers.cseq.method, m.headers['call-id'], m.headers.via[0].params.branch].join();
}

// 创建事务层：按事务键维护进行中的服务端/客户端事务，负责创建对应状态机、
// 绑定连接 send/release、分派入站消息，以及 destroy 时关闭全部事务。
function makeTransactionLayer(options, transport) {
  var server_transactions = Object.create(null);
  var client_transactions = Object.create(null);

  return {
    // 创建服务端事务：按请求方法选 INVITE 或通用状态机，保存到表并在 cleanup 时
    // 删除记录、释放连接；send.reliable 标记当前连接是否为可靠传输（非 UDP）。
    createServerTransaction: function(rq, cn) {
      var id = makeTransactionId(rq);
      var send = cn.send.bind(cn);
      send.reliable = cn.protocol && cn.protocol.toUpperCase() !== 'UDP';

      return server_transactions[id] = (rq.method === 'INVITE' ? createInviteServerTransaction : createServerTransaction)(
        send,
        function() {
          delete server_transactions[id];
          cn.release();
        });
    },
    // 创建客户端事务：非 CANCEL 请求在顶层 Via 生成新 branch，兼容字符串 CSeq，
    // 按方法选状态机并登记到表，事务结束时删除记录并释放连接。
    createClientTransaction: function(connection, rq, callback) {
      if(rq.method !== 'CANCEL') rq.headers.via[0].params.branch = generateBranch();
      
      
      if(typeof rq.headers.cseq !== 'object')
        rq.headers.cseq = parseCSeq({s: rq.headers.cseq, i:0});

      var send = connection.send.bind(connection);
      send.reliable = connection.protocol.toUpperCase() !== 'UDP';
      
      var id = makeTransactionId(rq);
      return client_transactions[id] = 
        (rq.method === 'INVITE' ? createInviteClientTransaction : createClientTransaction)(rq, send, callback, function() { 
          delete client_transactions[id];
          connection.release();
        }, 
        options);
    },
    // 按消息事务键查找服务端事务（用于把重传交给对应状态机）。
    getServer: function(m) {
      return server_transactions[makeTransactionId(m)];
    },
    // 按消息事务键查找客户端事务（用于把响应分发给等待中的请求）。
    getClient: function(m) {
      return client_transactions[makeTransactionId(m)];
    },
    // 销毁事务层：对所有客户端/服务端事务调用 shutdown 触发 cleanup 并清除连接引用。
    destroy: function() {
      Object.keys(client_transactions).forEach(function(x) { client_transactions[x].shutdown(); });
      Object.keys(server_transactions).forEach(function(x) { server_transactions[x].shutdown(); });
    }
  };
}

exports.makeTransactionLayer = makeTransactionLayer;

// RFC 3261 §21.6: 6xx responses are global failures — must not retry on any other address.
// 603 Decline: callee explicitly declined
// 607 Unwanted (RFC 8197): call flagged as spam/unwanted
// 608 Rejected: call rejected by intermediary
function isGlobalFailure(status) {
  return status >= 600 && status <= 699;
}

exports.isGlobalFailure = isGlobalFailure;

// 顺序尝试候选地址发起客户端事务：先移除当前地址；6xx 全局失败立即停止并返回，
// 503/408 或连接错误继续尝试下一地址，全部耗尽时返回最后状态码（默认 404）。
function sequentialSearch(transaction, connect, addresses, rq, callback, errorLog) {
  if(rq.method !== 'CANCEL') {
    if(!rq.headers.via) rq.headers.via = [];
    rq.headers.via.unshift({params:{}});
  }

  var onresponse;
  var lastStatusCode;
  // 尝试下一个候选地址：成功建立连接则把响应事件交给 searching，否则合成 503
  // （本地 flow 找不到时用 430）并继续；地址用尽后把最后状态码交给调用方。
  function next() {
    onresponse = searching;

    if(addresses.length > 0) {
      try {
        var address = addresses.shift();
        var client = transaction(connect(address, function(err) {
          if(err) {
            if(errorLog) errorLog(err);
          }
          client.message(makeResponse(rq, 503));
        }), rq, function() { onresponse.apply(null, arguments); });
      }
      catch(e) {
        onresponse(address.local ? makeResponse(rq, 430) : makeResponse(rq, 503));
      }
    }
    else {
      onresponse = callback;
      onresponse(makeResponse(rq, lastStatusCode || 404));
    }
  }

  // 处理当前地址返回的响应：记录状态码，6xx 全局失败清空剩余地址并立即回调；
  // 503/408 按 RFC 3263 故障转移重试，其他 >100 最终响应结束搜索并原样回调。
  function searching(rs) {
    lastStatusCode = rs.status;

    // 6xx Global Failure: stop all retries immediately (RFC 3261 §21.6)
    if(isGlobalFailure(rs.status)) {
      addresses.length = 0; // clear remaining addresses — no retry allowed
      onresponse = callback;
      callback(rs);
      return;
    }

    // RFC 3263 §4.3 — failover on transport errors and 503
    if(rs.status === 503 || rs.status === 408)
      return next();
    else if(rs.status > 100)
      onresponse = callback;

    callback(rs);
  }

  next();
}

// 创建独立 SIP 实例（协议栈入口）：装配多协议传输与事务层，返回带 send/
// encodeFlowUri/decodeFlowUri/isFlowUri/hostname/destroy 的对象；收到的响应交给
// 对应客户端事务，请求交给服务端事务并回调上层，异常只记录日志不外泄。
exports.create = function(options, callback) {
  var errorLog = (options.logger && options.logger.error) || function() {};

  var transport = makeTransport(options, function(m,remote) {
    try {
      var t = m.method ? transaction.getServer(m) : transaction.getClient(m);

      if(!t) {
        if(m.method && m.method !== 'ACK') {
          var t = transaction.createServerTransaction(m, transport.get(remote));
          try {
            callback(m,remote);
          } catch(e) {
            t.send(makeResponse(m, '500', 'Internal Server Error'));
            throw e;
          } 
        }
        else if(m.method === 'ACK') {
          callback(m,remote);
        }
      }
      else {
        t.message && t.message(m, remote);
      }
    } 
    catch(e) {
      errorLog(e);
    }
  });
  
  var transaction = makeTransactionLayer(options, transport.open.bind(transport));
  var hostname = options.publicAddress || options.address || options.hostname || os.hostname();
  var port = options.port || 5060;
  var rbytes = crypto.randomBytes(20);

  // 把 flow 五元组（协议、远端地址/端口、本地地址/端口）连同 HMAC-SHA1 签名编码为
  // URL 安全的 base64 token，用于在 URI 中携带本机 flow 信息并防伪造。
  function encodeFlowToken(flow) {
    var s = [flow.protocol, flow.address, flow.port, flow.local.address, flow.local.port].join();
    var h = crypto.createHmac('sha1', rbytes);
    h.update(s);
    return toBase64([h.digest('base64'), s].join());
  }

  // 解码并校验 flow token：拆分六段恢复 flow 对象，重新编码比较以确认签名未被篡改。
  function decodeFlowToken(token) {
    var s = (Buffer.from(token, 'base64')).toString('ascii').split(',');
    if(s.length != 6) return;

    var flow = {protocol: s[1], address: s[2], port: +s[3], local: {address: s[4], port: +s[5]}};

    return encodeFlowToken(flow) == token ? flow : undefined;
  }       
  
  return {
    // 发送 SIP 消息（响应或请求）：响应交给服务端事务重发；请求先解析目标 URI、
    // 处理 Route 集与本地 flow，再解析地址并建立客户端事务；ACK 直接发送不加事务。
    send: function(m, callback) {
      if(m.method === undefined) {
        var t = transaction.getServer(m);
        t && t.send && t.send(m);
      }
      else {
        // Transaction handle proxy — captures the client transaction once created
        // 事务句柄代理：一旦 sequentialSearch 创建了真实客户端事务就记录引用，
        // 供调用方在 CANCEL/超时或清理时调用 shutdown()。
        var txHandle = {
          _tx: null,
          shutdown: /* 底层事务尚未创建时安全无操作，已创建则转交关闭 */ function() { if(this._tx) this._tx.shutdown(); }
        };

        var hop = parseUri(m.uri);

        if(!hop) {
          errorLog(new Error("Failed to parse URI: " + m.uri));
          if(callback) callback(makeResponse(m, 400, 'Bad Request'));
          return txHandle;
        }

        if(typeof m.headers.route === 'string') {
          try {
            m.headers.route = parsers.route({s: m.headers.route, i:0});
          }
          catch(e) {
            m.headers.route = undefined;
          }
        }

        if(m.headers.route && m.headers.route.length > 0) {
          var routeHop = parseUri(m.headers.route[0].uri);
          if(routeHop) {
            hop = routeHop;
            if(hop.host === hostname && hop.port === port) {
              m.headers.route.shift();
            }
            else if(hop.params.lr === undefined) {
              m.headers.route.shift();
              m.headers.route.push({uri: m.uri});
              m.uri = hop;
            }
          }
        }

        (function(callback) {
          if(hop.host === hostname && hop.port === port) {
            var flow = decodeFlowToken(hop.user);
            callback(flow ? [flow] : []);
          }
          else
            resolve(hop, callback);
        })(function(addresses) {
          if(m.method === 'ACK') {
            if(!Array.isArray(m.headers.via))
              m.headers.via = [];

            if(m.headers.via.length === 0)
              m.headers.via.unshift({params: {branch: generateBranch()}});

            if(addresses.length === 0) {
              errorLog(new Error("ACK: couldn't resolve " + stringifyUri(m.uri)));
              return;
            }

            var cn = transport.open(addresses[0], errorLog);
            try {
              cn.send(m);
            }
            catch(e) {
              errorLog(e);
            }
            finally {
              cn.release();
            }
          }
          else {
            // Wrap createClientTransaction to capture the transaction reference
            var origCreate = transaction.createClientTransaction.bind(transaction);
            sequentialSearch(function(connection, rq, cb) {
              var tx = origCreate(connection, rq, cb);
              txHandle._tx = tx;
              return tx;
            }, transport.open.bind(transport), addresses, m, callback || function() {}, errorLog);
          }
        });

        return txHandle;
      }
    },
    // 为指定 flow 生成带签名 token 的本地 SIP(S) URI，供 Record-Route/Contact 等携带。
    encodeFlowUri: function(flow) {
      return {schema: flow.protocol === 'TLS' ? 'sips' : 'sip', user: encodeFlowToken(flow), host: hostname, params:{}};
    },
    // 解析 flow URI 并校验其主机名属于本实例；不属于或签名不符时返回 undefined。
    decodeFlowUri: function(uri) {
      uri = parseUri(uri);
      return uri.host === hostname ? decodeFlowToken(uri.user) : undefined;
    },
    // 判断 URI 是否不是本实例可解码的 flow URI（上游语义：失败取反）。
    isFlowUri: function(uri) {
      return !!!decodeFlowUri(uri);
    },
    // 返回本实例对外公布的主机名（publicAddress/address/hostname 或本机名）。
    hostname: function() { return hostname; },
    // 销毁事务层与传输，释放全部套接字与定时器；供 SipStack.stop()/dispose 调用。
    destroy: function() {
      transaction.destroy();
      transport.destroy();
    }
  } 
}

// 以单实例模式启动 SIP：创建实例后把 send/stop/flow URI 等辅助挂到导出的 sip 模块上，
// 供依赖全局单份传输的旧调用方式使用（本插件的 SipStack 走 create()）。
exports.start = function(options, callback) {
  var r = exports.create(options, callback);

  exports.send = r.send;
  exports.stop = r.destroy;
  exports.encodeFlowUri = r.encodeFlowUri;
  exports.decodeFlowUri = r.decodeFlowUri;
  exports.isFlowUri = r.isFlowUri;
  exports.hostname = r.hostname;
}
