const http = require('http');
const https = require('https');
const net = require('net');
const crypto = require('crypto');
const dataHandler = require('./datahandler');
const storage = require('./storage');
const consoleCmd = require('./console');
const { serverConfig, configExists, configSave } = require('./server_config');

function parseMarkdown(parsed) {
  parsed = parsed.replace(/<\/?[^>]+(>|$)/g, '');
  
  var grayTextRegex = /--(.*?)--/g;
  parsed = parsed.replace(grayTextRegex, '<span class="text-gray">$1</span>');
  
  var boldRegex = /\*\*(.*?)\*\*/g;
  parsed = parsed.replace(boldRegex, '<strong>$1</strong>');
  
  var italicRegex = /\*(.*?)\*/g;
  parsed = parsed.replace(italicRegex, '<em>$1</em>');
  
  var linkRegex = /\[([^\]]+)]\(([^)]+)\)/g;
  parsed = parsed.replace(linkRegex, '<a href="$2" target="_blank">$1</a>');
  
  parsed = parsed.replace(/\n/g, '<br>');
  
  return parsed;
}

function removeMarkdown(parsed) {
  parsed = parsed.replace(/<\/?[^>]+(>|$)/g, '');
  
  var grayTextRegex = /--(.*?)--/g;
  parsed = parsed.replace(grayTextRegex, '$1');
  
  var boldRegex = /\*\*(.*?)\*\*/g;
  parsed = parsed.replace(boldRegex, '$1');
  
  var italicRegex = /\*(.*?)\*/g;
  parsed = parsed.replace(italicRegex, '$1');
  
  var linkRegex = /\[([^\]]+)]\(([^)]+)\)/g;
  parsed = parsed.replace(linkRegex, '$1');
  
  return parsed;
}

function authenticateWithXdrd(client, salt, password) {
  const sha1 = crypto.createHash('sha1');
  const saltBuffer = Buffer.from(salt, 'utf-8');
  const passwordBuffer = Buffer.from(password, 'utf-8');
  sha1.update(saltBuffer);
  sha1.update(passwordBuffer);

  const hashedPassword = sha1.digest('hex');
  client.write(hashedPassword + '\n');
  client.write('x\n');
}

const cleanIp = (ip) => String(ip || '').replace(/\s+/g, '').replace(/^::ffff:/, '').split('%')[0];

// Proxies allowed to set x-forwarded-for: loopback (frp tunnel, cloudflared, local nginx), LAN, and Cloudflare.
// Cloudflare ranges from https://www.cloudflare.com/ips/
const trustedProxies = new net.BlockList();
[
  '127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16',
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18',
  '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17',
  '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
].forEach((cidr) => { const [a, b] = cidr.split('/'); trustedProxies.addSubnet(a, +b, 'ipv4'); });
[
  '::1/128', 'fc00::/7', 'fe80::/10',
  '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32',
  '2a06:98c0::/29', '2c0f:f248::/32',
].forEach((cidr) => { const [a, b] = cidr.split('/'); trustedProxies.addSubnet(a, +b, 'ipv6'); });

function isTrustedProxy(ip) {
  const family = net.isIP(ip);
  return !!family && trustedProxies.check(ip, family === 6 ? 'ipv6' : 'ipv4');
}

// The connection's address chain, client side first: x-forwarded-for plus the socket peer.
// x-forwarded-for is only believed when the peer is a trusted proxy; anyone else could have written it.
function getClientIps(req) {
  const peer = cleanIp(req.socket?.remoteAddress);
  const forwarded = req.headers['x-forwarded-for'];
  if (!forwarded || !isTrustedProxy(peer)) return [peer].filter(Boolean);
  return [...String(forwarded).split(',').map(cleanIp), peer].filter(Boolean);
}

// The real client: the rightmost address not belonging to a trusted proxy. Entries left of it are
// client-supplied and can be faked. A chain of only trusted hops is a LAN client, so take the first.
function getClientIp(req) {
  const ips = getClientIps(req);
  for (let i = ips.length - 1; i >= 0; i--) {
    if (!isTrustedProxy(ips[i])) return ips[i];
  }
  return ips[0];
}

// Who is connecting, from the request
function getClient(req) {
  const ip = getClientIp(req);
  return {
    ip,
    // LAN/loopback, exempt from the per-IP connection limit
    isLocal: !ip || ip === '127.0.0.1' || ip === '::1' || /^(10\.|192\.168\.|172\.16\.)/.test(ip),
    // Server-side localhost socket (no browser Origin), not counted as a user
    isInternal: ip === '127.0.0.1' && !req.headers.origin?.trim(),
  };
}

// Prefix length a plain IPv6 ban covers: ISPs hand each customer a /64 and privacy addresses rotate inside it
const IPV6_BAN_PREFIX = 64;

// Builds a BlockList for one ban value: an IP, a CIDR range, or several of those comma-separated.
// net.BlockList compares parsed addresses, so case, zero compression and leading zeros don't matter.
function banBlockList(value) {
  const list = new net.BlockList();
  for (const part of String(value || '').split(',')) {
    const [addr, bits] = cleanIp(part.replace(/[\[\]]/g, '')).split('/');
    const family = net.isIP(addr);
    if (!family) continue;
    const type = family === 6 ? 'ipv6' : 'ipv4';
    const prefix = bits !== undefined ? parseInt(bits, 10) : (family === 6 ? IPV6_BAN_PREFIX : 32);
    if (Number.isNaN(prefix)) continue;
    list.addSubnet(addr, Math.min(prefix, family === 6 ? 128 : 32), type);
  }
  return list;
}

// True if the IP falls inside the ban value
function ipMatchesBan(ip, banValue) {
  const addr = cleanIp(ip);
  const family = net.isIP(addr);
  if (!family) return false;
  return banBlockList(banValue).check(addr, family === 6 ? 'ipv6' : 'ipv4');
}

const banValue = (entry) => (Array.isArray(entry) ? entry[0] : entry);

// Returns the matching ban entry. Any IP in the proxy chain matches
function isBanned(req) {
  const ips = getClientIps(req);
  return (serverConfig.webserver.banlist || []).find(entry => ips.some(ip => ipMatchesBan(ip, banValue(entry))));
}

function fetchIpInfo(ip, timeoutMs = 1500) {
  return new Promise((resolve) => {
    if (!ip || !net.isIP(ip)) return resolve({});

    // ip-api.com free tier is HTTP only, 45 req/min
    const req = http.get(`http://ip-api.com/json/${ip}?fields=status,country,countryCode,regionName,city,isp,as`, { timeout: timeoutMs }, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => {
        try {
          const data = JSON.parse(body);
          resolve(data.status === 'success' ? data : {});
        } catch (e) {
          resolve({});
        }
      });
    });

    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve({}));
  });
}

const ipInfoCache = new Map(); // ip -> Promise of info, shared by parallel connects

function getIpInfo(clientIp) {
  if (!ipInfoCache.has(clientIp)) {
    ipInfoCache.set(clientIp, fetchIpInfo(clientIp).then((info) => {
      if (!info.country) ipInfoCache.delete(clientIp); // retry failed lookups next time
      return info;
    }));
  }
  return ipInfoCache.get(clientIp);
}

function handleConnect(clientIp, currentUsers, ws, callback) {
  getIpInfo(clientIp).then((info) => processConnection(clientIp, info, currentUsers, ws, callback));
}

// Resolves true if the IP's AS is on the banned_as list
function isBannedAS(clientIp) {
  return getIpInfo(clientIp).then((info) => new Promise((resolve) =>
    fetchBannedAS((error, bannedAS) => {
      const banned = bannedAS.some((as) => info.as?.includes(as));
      if (banned) {
        const now = Date.now();
        if (now - (recentBannedIps.get(clientIp) || 0) > 300 * 1000) {
          consoleCmd.logWarn(`Banned AS list client kicked (${clientIp})`);
          recentBannedIps.set(clientIp, now);
        }
      }
      resolve(banned);
    })));
}

let bannedASCache = { data: null, timestamp: 0 };

function fetchBannedAS(callback) {
  const now = Date.now();
  if (bannedASCache.data && now - bannedASCache.timestamp < 10 * 60 * 1000) {
    return callback(null, bannedASCache.data);
  }

  const req = https.get("https://fmdx.org/banned_as.json", { family: 4 }, (banResponse) => {
    let banData = "";

    banResponse.on("data", (chunk) => {
      banData += chunk;
    });

    banResponse.on("end", () => {
      try {
        const bannedAS = JSON.parse(banData).banned_as || [];
        bannedASCache = { data: bannedAS, timestamp: now };
        callback(null, bannedAS);
      } catch (error) {
        console.error("Error parsing banned AS list:", error);
        callback(null, []); // Default to allowing user
      }
    });
  });

  // Set timeout for the request (5 seconds)
  req.setTimeout(5000, () => {
    console.error("Error: Request timed out while fetching banned AS list.");
    req.abort();
    callback(null, []); // Default to allowing user
  });

  req.on("error", (err) => {
    console.error("Error fetching banned AS list:", err);
    callback(null, []); // Default to allowing user
  });
}

const recentBannedIps = new Map(); // Store clientIp -> timestamp

function processConnection(clientIp, locationInfo, currentUsers, ws, callback) {
  const options = { year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" };
  const connectionTime = new Date().toLocaleString([], options);

  const userLocation =
    locationInfo && locationInfo.country !== undefined
      ? [
          locationInfo.city,
          locationInfo.regionName && /\p{L}/u.test(String(locationInfo.regionName))
            ? locationInfo.regionName
            : undefined,
          locationInfo.countryCode,
        ]
          .filter(Boolean)
          .join(', ')
      : 'Unknown';

  const userLocationForLog = locationInfo?.isp ? `${userLocation} (${locationInfo.isp})` : userLocation;

  // Refreshes / extra tabs within a minute reuse the IP's last entry instead of flooding the log
  let logEntry = storage.connectionLog.find(e => e.ip === clientIp);
  if (logEntry && (!logEntry.disconnected || Date.now() - logEntry.disconnected < 60000)) {
    logEntry.disconnected = null;
  } else {
    logEntry = { ip: clientIp, location: userLocationForLog, connected: Date.now(), disconnected: null };
    storage.connectionLog.unshift(logEntry);
    storage.connectionLog.length = Math.min(storage.connectionLog.length, 100);
  }

  storage.connectedUsers.push({
    logEntry,
    ip: clientIp,
    location: userLocation,
    isp: locationInfo?.isp,
    as: locationInfo?.as,
    time: connectionTime,
    instance: ws,
  });

  consoleCmd.logInfo(
    `Web client \x1b[32mconnected\x1b[0m (${clientIp}) \x1b[90m[${currentUsers}]\x1b[0m Location: ${userLocationForLog}`
  );

  callback("User allowed");
}

function formatUptime(uptimeInSeconds) {
  const secondsInMinute = 60;
  const secondsInHour = secondsInMinute * 60;
  const secondsInDay = secondsInHour * 24;
  
  const days = Math.floor(uptimeInSeconds / secondsInDay);
  const hours = Math.floor((uptimeInSeconds % secondsInDay) / secondsInHour);
  const minutes = Math.floor((uptimeInSeconds % secondsInHour) / secondsInMinute);
  
  return `${days}d ${hours}h ${minutes}m`;
}

let incompleteDataBuffer = '';

function resolveDataBuffer(data, wss, rdsWss) {
  var receivedData = incompleteDataBuffer + data.toString();
  const isIncomplete = (receivedData.slice(-1) != '\n');
  
  if (isIncomplete) {
    const position = receivedData.lastIndexOf('\n');
    if (position < 0) {
      incompleteDataBuffer = receivedData;
      receivedData = '';
    } else {
      incompleteDataBuffer = receivedData.slice(position + 1);
      receivedData = receivedData.slice(0, position + 1);
    }
  } else {
    incompleteDataBuffer = '';
  }
  
  if (receivedData.length) {
        dataHandler.handleData(wss, receivedData, rdsWss);
    };
}

// Kicks every connected client inside the given IP, CIDR range or comma-separated list (IPv6 covers the /64)
function kickClient(ipAddress) {
  const targets = storage.connectedUsers.filter(client => client.instance && ipMatchesBan(client.ip, ipAddress));
  if (!targets.length) {
    consoleCmd.logInfo(`Kicking client ${ipAddress} failed. No suitable client found.`);
    return;
  }
  for (const target of targets) {
    // Send a termination message, then close after a short delay so the client receives it
    target.instance.send('KICK');
    setTimeout(() => {
      target.instance.close();
      consoleCmd.logInfo(`Web client kicked (${target.ip})`);
    }, 500);
  }
}

function checkIPv6Support(callback) {
  const server = net.createServer();

  server.listen(0, '::1', () => {
    server.close(() => callback(true));
  }).on('error', (error) => {
    if (error.code === 'EADDRNOTAVAIL') {
      callback(false);
    } else {
      callback(false);
    }
  });
}

function checkLatency(host, port = 80, timeout = 2000) {
  return new Promise(resolve => {
    const start = Date.now();

    const socket = net.connect({ host, port });

    socket.setTimeout(timeout);

    socket.on("connect", () => {
      const latency = Date.now() - start;
      socket.destroy();
      resolve(latency);  // ms
    });

    socket.on("timeout", () => {
      socket.destroy();
      resolve(null);     // timed out
    });

    socket.on("error", () => {
      resolve(null);     // offline
    });
  });
}

// Returns a per-connection filter: (message) => command
function createAntispam(ws, clientIp, lengthCommands, endpointName, maxPayloadSize = 1024 * 1024) {
  const userCommands = {};
  let recentCommands = [];
  let lastWarn = 0;

  return (message) => {
    const command = message.toString().replace(/[\r\n]+/g, '');
    const now = Date.now();
    if (endpointName === 'text') consoleCmd.logDebug(`Command received from \x1b[90m${clientIp}\x1b[0m: ${command}`);

    if (command.length > maxPayloadSize) {
      consoleCmd.logWarn(`Command from \x1b[90m${clientIp}\x1b[0m on \x1b[90m/${endpointName}\x1b[0m exceeded maximum payload size (${parseInt(command.length / 1024)} KB / ${parseInt(maxPayloadSize / 1024)} KB).`);
      return "";
    }

    // 8 or more commands within 20 ms = bot, auto ban
    recentCommands = recentCommands.filter(t => now - t <= 20);
    recentCommands.push(now);
    if (recentCommands.length >= 8) {
      consoleCmd.logWarn(`User \x1b[90m${clientIp}\x1b[0m is spamming with rapid commands. Connection will be terminated and user will be banned.`);

      if (!serverConfig.webserver.banlist.some(banEntry => ipMatchesBan(clientIp, banValue(banEntry)))) {
        serverConfig.webserver.banlist.push([clientIp, 'Unknown', Date.now(), '[Auto ban] Spam']);
        consoleCmd.logInfo(`User \x1b[90m${clientIp}\x1b[0m has been added to the banlist due to extreme spam.`);
        configSave();
      }

      ws.close(1008, 'Bot-like behavior detected');
      return command;
    }

    // Same command more than lengthCommands times per second = kick
    userCommands[command] = (userCommands[command] || []).filter(t => now - t <= 1000);
    userCommands[command].push(now);
    if (userCommands[command].length > lengthCommands) {
      if (now - lastWarn > 1000) {
        consoleCmd.logWarn(`User \x1b[90m${clientIp}\x1b[0m is spamming command "${command}" in /${endpointName}. Connection will be terminated.`);
        lastWarn = now;
      }
      ws.close(1008, 'Spamming detected');
    }

    return command;
  };
}

const escapeHtml = (unsafe) => {
  return unsafe
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
};


module.exports = {
  authenticateWithXdrd, parseMarkdown, handleConnect, removeMarkdown, formatUptime, resolveDataBuffer, kickClient, checkIPv6Support, checkLatency, createAntispam, getClient, getClientIp, isBanned, isBannedAS, ipMatchesBan, escapeHtml
}