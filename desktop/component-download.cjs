'use strict';
const http = require('node:http');
const https = require('node:https');
const { Readable } = require('node:stream');

async function withIdleAbort(signal, idleMs, execute) {
  const stop = new AbortController();
  const combined = AbortSignal.any([signal, stop.signal]);
  combined.throwIfAborted();
  let timer;
  const touch = () => {
    clearTimeout(timer);
    timer = setTimeout(() => stop.abort(Object.assign(new Error('NET 下载长时间未收到数据。'), { code: 'ETIMEDOUT' })), idleMs);
    timer.unref();
  };
  touch();
  try { return await execute(combined, touch); }
  catch (error) { combined.throwIfAborted(); throw error; }
  finally { clearTimeout(timer); }
}

// Keep the native IncomingMessage backpressure and EOF together. The embedded
// fetch implementation can assert on a connection-close response while a slow
// disk write has paused its parser. Redirect eligibility belongs to the caller.
function componentFetch(input, { headers, signal, redirect = 'error' } = {}) {
  const url = new URL(input);
  const loopback = url.protocol === 'http:' && url.hostname === '127.0.0.1';
  if ((!loopback && url.protocol !== 'https:') || url.username || url.password) {
    throw Error('组件下载地址无效。');
  }
  const client = loopback ? http : https;
  return new Promise((resolve, reject) => {
    const request = client.get(url, {
      signal, headers: { 'User-Agent': 'Ester-Studio-Portable', 'Accept-Encoding': 'identity', ...headers },
    }, response => {
      const status = response.statusCode;
      if (!Number.isInteger(status) || status < 200 || status > 599) {
        response.destroy();
        reject(Error('组件下载源返回无效 HTTP 状态。'));
        return;
      }
      if (redirect === 'error' && status >= 300 && status < 400) {
        response.destroy();
        reject(Error('发行信息地址发生重定向。'));
        return;
      }
      const metadata = new Headers();
      for (const key of ['location','content-length','content-type']) {
        if (typeof response.headers[key] === 'string') metadata.set(key, response.headers[key]);
      }
      if (status === 204 || status === 205 || status === 304) {
        response.resume();
        resolve(new Response(null, { status, headers: metadata }));
      } else {
        const body = Readable.toWeb(response, {
          strategy: { highWaterMark: response.readableHighWaterMark, size: chunk => chunk.byteLength },
        });
        resolve(new Response(body, { status, headers: metadata }));
      }
    });
    request.on('error', reject);
  });
}
function createDesktopComponentFetch(net, getSession) {
  return async (input, options = {}) => {
    const url=new URL(input);
    if(url.protocol !== 'https:' || url.username || url.password) throw Error('组件下载仅接受不带凭据的 HTTPS 地址。');
    const redirect=options.redirect ?? 'error';
    const downloadSession = getSession?.();
    let response;
    try {
      response = await (downloadSession ?? net).fetch(url.href,{method:'GET',credentials:'omit',redirect,signal:options.signal,headers:options.headers});
    } catch (error) {
      // Electron 44 rejects manual redirects instead of returning their Location.
      if (redirect !== 'manual' || options.signal?.aborted || !/redirect was cancel(?:l)?ed/i.test(error.message)) throw error;
    }
    // Some Chromium builds conceal manual redirect metadata. Ask the same system-proxy
    // session for the first hop with automatic following disabled.
    if (response && (redirect !== 'manual' || (response.type !== 'opaqueredirect' && response.status !== 0))) return response;
    await response?.body?.cancel();
    return new Promise((resolve,reject)=>{
      options.signal?.throwIfAborted();
      const req=net.request({url:url.href,method:'GET',redirect:'manual',useSessionCookies:false,credentials:'omit',...(downloadSession && {session:downloadSession})});
      const abort=()=>{req.abort();reject(options.signal.reason);};
      options.signal?.addEventListener('abort',abort,{once:true});
      req.on('close',()=>options.signal?.removeEventListener('abort',abort));
      req.on('error',reject);
      req.on('redirect',(status,_method,target)=>{
        resolve(new Response(null,{status,headers:{location:target}}));req.abort();
      });
      req.on('response',res=>{
        const headers=new Headers();
        for(const name of ['content-length','content-type','location']){
          const value=res.headers[name];if(value!==undefined)headers.set(name,Array.isArray(value)?value[0]:value);
        }
        resolve(new Response([204,205,304].includes(res.statusCode)?null:Readable.toWeb(res),{status:res.statusCode,headers}));
      });
      req.end();
    });
  };
}
module.exports = { componentFetch, createDesktopComponentFetch, withIdleAbort };
