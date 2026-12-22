/*
 * dsh-sip-notify vendored SDP 解析/序列化工具
 *
 * 职责：把 SIP 报文中的 SDP 文本解析成便于访问的树形对象（会话级字段 + m 数组，
 * 每个媒体行带自己的 a/c/b 等属性），并把该对象序列化回以 CRLF 分隔的 SDP 文本；
 * 另提供 setConnectionAddress 用于在呼叫前把连接地址改写为对外公布的本机地址。
 * 仅做文本协议处理，不直接读写网络或媒体；由 SipStack 与第三方 Dialog/测试复用。
 *
 * 边界与不变量：解析器只识别单字母行前缀并按出现顺序保存 a= 行；m 行的 fmt 转为
 * 数字数组，o= 行无默认值而序列化时补常用缺省；本文件不校验 SDP 语义合法性。
 * 与上游 @vexyl.ai/sip 1.0.4 相比仅新增了 setConnectionAddress 导出。
 */
var util = require('util');

// 按 SDP 单字母行类型分派的解析器表；未知字段保留原始字符串，a= 属性保持原文。
var parsers = {
  // 解析 o= 会话源行，拆出用户名、会话 id/版本、网络类型、地址类型与源地址。
  o: function(o) {
    var t = o.split(/\s+/);
    return {
      username: t[0],
      id : t[1],
      version : t[2],
      nettype : t[3],
      addrtype : t[4],
      address : t[5]
    };
  },
  // 解析 c= 连接行，拆出网络类型、地址类型与连接地址。
  c: function(c) {
    var t = c.split(/\s+/);
    return { nettype: t[0], addrtype: t[1], address: t[2] };
  },
  // 解析 m= 媒体行，提取媒体类型、端口（含可选的 /端口数）、传输协议与 payload 列表。
  m: function(m) {
    var t = /^(\w+) +(\d+)(?:\/(\d))? +(\S+) (\d+( +\d+)*)/.exec(m);

    return {
      media: t[1],
      port: +t[2],
      portnum: +(t[3] || 1),
      proto: t[4],
      fmt: t[5].split(/\s+/).map(function(x) { return +x; })
    };
  },
  // a= 属性行保留冒号后的原始字符串，不在此处拆分方向/键值。
  a: function(a) {
    return a;
  }
};

// 将 SDP 文本按 CRLF 切成行并解析为对象；a= 优先挂到当前 m= 媒体段，尚未进入媒体段时挂到会话根。
exports.parse = function(sdp) {
  var sdp = sdp.split(/\r\n/);
  
  var root = {};
  var m;
  root.m = [];

  for(var i = 0; i < sdp.length; ++i) {
    var tmp = /^(\w)=(.*)/.exec(sdp[i]);
    
    if(tmp) {

    var c = (parsers[tmp[1]] || function(x) { return x;})(tmp[2]);
    switch(tmp[1]) {
    case 'm':
      if(m) root.m.push(m);
      m = c;
      break;
    case 'a':
      var o = (m || root);
      if(o.a === undefined) o.a = [];
      o.a.push(c);
      break;
    default:
      (m || root)[tmp[1]] = c;
      break;
    }
    }
  }

  if(m) root.m.push(m);
  
  return root;
};

// 按行类型把解析后的字段写回 SDP 文本的序列化器表，为缺失的常用字段提供缺省值。
var stringifiers = {
  // 序列化 o= 行；用户名缺省为 '-'，网络/地址类型缺省为 IN/IP4。
  o: function(o) {
    return [o.username || '-', o.id, o.version, o.nettype || 'IN', o.addrtype || 'IP4', o.address].join(' '); 
  },
  // 序列化 c= 行；网络/地址类型缺省为 IN/IP4，地址保持调用方给定值。
  c: function(c) {
    return [c.nettype || 'IN', c.addrtype || 'IP4', c.address].join(' ');
  },
  // 序列化 m= 行；媒体类型/传输协议缺省为 audio/RTP/AVP，fmt 以空格连接。
  m: function(m) {
    return [m.media || 'audio', m.port, m.proto || 'RTP/AVP', m.fmt.join(' ')].join(' ');
  }
};

// 序列化单个 SDP 字段：数组逐项输出，有值走对应 stringifier，缺失但给出 def 时写默认行。
function stringifyParam(sdp, type, def) {
  if(sdp[type] !== undefined) {
    // 把单个字段值交给对应 stringifier（或原样转字符串）并拼成 "type=value\r\n"。
    var stringifier = function(x) { return type + '=' + ((stringifiers[type] && stringifiers[type](x)) || x) + '\r\n'; };

    if(Array.isArray(sdp[type]))
      return sdp[type].map(stringifier).join('');

    return stringifier(sdp[type]);
  }

  if(def !== undefined)
    return type + '=' + def + '\r\n';
  return '';
}

// 把 SDP 对象序列化为规范顺序的文本：会话级字段按固定顺序，随后逐个输出媒体段及其行。
exports.stringify = function(sdp) {
  var s = '';
  
  s += stringifyParam(sdp, 'v', 0);
  s +=  stringifyParam(sdp, 'o');
  s +=  stringifyParam(sdp, 's', '-');
  s +=  stringifyParam(sdp, 'i');
  s +=  stringifyParam(sdp, 'u');
  s +=  stringifyParam(sdp, 'e');
  s +=  stringifyParam(sdp, 'p');
  s +=  stringifyParam(sdp, 'c');
  s +=  stringifyParam(sdp, 'b');
  s +=  stringifyParam(sdp, 't', '0 0');
  s +=  stringifyParam(sdp, 'r');
  s +=  stringifyParam(sdp, 'z');
  s +=  stringifyParam(sdp, 'k');
  s +=  stringifyParam(sdp, 'a');
  sdp.m.forEach(function(m) {
    s += stringifyParam({m:m}, 'm');
    s +=  stringifyParam(m, 'i');
    s +=  stringifyParam(m, 'c');
    s +=  stringifyParam(m, 'b');
    s +=  stringifyParam(m, 'k');
    s +=  stringifyParam(m, 'a');
  });

  return s;
}

/**
 * Replace all connection addresses (session-level and per-media c= lines)
 * with the given publicAddress. Required so SDP advertises a routable IP
 * instead of a private/bind address.
 * 中文说明：把会话级/媒体级 c= 连接地址以及 o= 源地址统一改写为 publicAddress，
 * 这样在 NAT 或绑定 0.0.0.0 的场景下，SDP 通告的是可路由的对外地址。
 * 只修改传入对象并返回它，不检查地址格式，也不改端口或媒体能力。
 */
exports.setConnectionAddress = function(sdp, publicAddress) {
  if(sdp.c) {
    sdp.c = { nettype: sdp.c.nettype || 'IN', addrtype: sdp.c.addrtype || 'IP4', address: publicAddress };
  }
  if(sdp.o) {
    sdp.o.address = publicAddress;
  }
  if(sdp.m) {
    sdp.m.forEach(function(m) {
      if(m.c) {
        m.c = { nettype: m.c.nettype || 'IN', addrtype: m.c.addrtype || 'IP4', address: publicAddress };
      }
    });
  }
  return sdp;
};
