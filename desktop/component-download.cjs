'use strict';
const http = require('node:http');
const https = require('node:https');
const { Readable } = require('node:stream');
const responseHeaders = ['location', 'content-length', 'content-type', 'content-range', 'content-encoding',
  'etag', 'last-modified', 'accept-ranges', 'retry-after', 'x-ratelimit-reset', 'x-ratelimit-remaining'];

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
function componentFetch(input, { headers, signal, redirect = 'error', devHttpOrigin, method = 'GET' } = {}) {
  if (method !== 'GET' && method !== 'HEAD') throw Error('组件请求方法无效。');
  const url = new URL(input);
  const loopback = url.protocol === 'http:' && url.hostname === '127.0.0.1';
  const configuredDevHttp = url.protocol === 'http:' && url.origin === devHttpOrigin;
  if ((!loopback && !configuredDevHttp && url.protocol !== 'https:') || url.username || url.password) {
    throw Error('组件下载地址无效。');
  }
  const client = url.protocol === 'http:' ? http : https;
  return new Promise((resolve, reject) => {
    const request = client.get(url, {
      method, signal, headers: { 'User-Agent': 'Ester-Studio-Portable', 'Accept-Encoding': 'identity', ...headers },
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
      for (const key of responseHeaders) {
        if (typeof response.headers[key] === 'string') metadata.set(key, response.headers[key]);
      }
      if (method === 'HEAD' || status === 204 || status === 205 || status === 304) {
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
    const configuredDevHttp = url.protocol === 'http:' && url.origin === options.devHttpOrigin;
    if ((!configuredDevHttp && url.protocol !== 'https:') || url.username || url.password) {
      throw Error('组件下载仅接受不带凭据的 HTTPS 地址。');
    }
    const redirect=options.redirect ?? 'error';
    const method = options.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD') throw Error('组件请求方法无效。');
    const headers = new Headers(options.headers);
    if (!headers.has('user-agent')) headers.set('user-agent', 'Ester-Studio-Portable');
    const downloadSession = getSession?.();
    if (redirect !== 'manual') {
      return (downloadSession ?? net).fetch(url.href,{method,credentials:'omit',redirect,
        cache:options.cache,signal:options.signal,headers});
    }
    // Chromium fetch can hide the first hop or reject it. Use the same download
    // session's native request without making a speculative duplicate request.
    if (options.cache === 'no-store' && !headers.has('cache-control')) headers.set('cache-control', 'no-store');
    return new Promise((resolve,reject)=>{
      options.signal?.throwIfAborted();
      const req=net.request({url:url.href,method,redirect:'manual',useSessionCookies:false,credentials:'omit',...(downloadSession && {session:downloadSession})});
      for (const [name, value] of headers) req.setHeader(name, value);
      let responseStream;
      const cleanup=()=>options.signal?.removeEventListener('abort',abort);
      const abort=()=>{
        const reason=options.signal.reason;
        responseStream?.destroy(reason instanceof Error ? reason : new Error('组件下载已取消。'));
        req.abort();
        reject(reason);
      };
      options.signal?.addEventListener('abort',abort,{once:true});
      req.on('close',()=>{if(!responseStream) cleanup();});
      req.on('error',error=>{
        responseStream?.destroy(error);
        cleanup();
        reject(error);
      });
      req.on('redirect',(status,_method,target)=>{
        resolve(new Response(null,{status,headers:{location:target}}));req.abort();
      });
      req.on('response',res=>{
        if (!Number.isInteger(res.statusCode) || res.statusCode < 200 || res.statusCode > 599) {
          req.abort();
          reject(new Error('组件下载源返回无效 HTTP 状态。'));
          return;
        }
        const headers=new Headers();
        for(const name of responseHeaders){
          const value=res.headers[name];if(value!==undefined)headers.set(name,Array.isArray(value)?value[0]:value);
        }
        const empty = method === 'HEAD' || [204,205,304].includes(res.statusCode);
        if (empty) res.resume();
        else {
          responseStream=res;
          res.once('end',cleanup);
          res.once('close',()=>{
            if(!res.readableEnded) req.abort();
            cleanup();
          });
        }
        resolve(new Response(empty ? null : Readable.toWeb(res),{status:res.statusCode,headers}));
      });
      req.end();
    });
  };
}
module.exports = { componentFetch, createDesktopComponentFetch, withIdleAbort };
