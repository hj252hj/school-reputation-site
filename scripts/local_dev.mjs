#!/usr/bin/env node
// 本地零依赖联调服务器：同时托管 web/ 静态页面与 worker/src/index.js 的 /api/* 路由。
// 仅从项目根目录 .env（或环境变量）读取 ZHIHU_API_KEY / DEEPSEEK_API_KEY，绝不打印密钥。
'use strict'

import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createWorker } from '../worker/src/index.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const WEB_DIR = path.join(ROOT, 'web')
const PORT = Number(process.env.PORT || 8787)

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
}

function loadEnvFile(filePath) {
  const out = {}
  if (!fs.existsSync(filePath)) return out
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/)
  for (const raw of lines) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const k = line.slice(0, eq).trim()
    let v = line.slice(eq + 1).trim()
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1)
    }
    if (k) out[k] = v
  }
  return out
}

const fileEnv = loadEnvFile(path.join(ROOT, '.env'))
const workerEnv = {
  ZHIHU_API_KEY: process.env.ZHIHU_API_KEY || fileEnv.ZHIHU_API_KEY || '',
  DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY || fileEnv.DEEPSEEK_API_KEY || '',
  ALLOWED_ORIGIN: process.env.ALLOWED_ORIGIN || fileEnv.ALLOWED_ORIGIN || '*',
  MOCK_MODE: 'false',
}

const worker = createWorker({ env: workerEnv })

function safeStaticPath(urlPath) {
  const clean = decodeURIComponent(urlPath.split('?')[0])
  const rel = clean === '/' ? '/index.html' : clean
  const resolved = path.resolve(WEB_DIR, '.' + rel)
  if (!resolved.startsWith(WEB_DIR)) return null
  return resolved
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url || '/', 'http://127.0.0.1:' + PORT)
  if (reqUrl.pathname.startsWith('/api/')) {
    try {
      const request = new Request(reqUrl.toString(), {
        method: req.method || 'GET',
        headers: req.headers,
      })
      const response = await worker.fetch(request)
      res.statusCode = response.status
      response.headers.forEach((v, k) => res.setHeader(k, v))
      const buf = Buffer.from(await response.arrayBuffer())
      res.end(buf)
    } catch (_) {
      res.statusCode = 500
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.end(JSON.stringify({ ok: false, error: '本地代理处理失败，请检查配置' }))
    }
    return
  }

  const filePath = safeStaticPath(reqUrl.pathname)
  if (!filePath || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    res.statusCode = 404
    res.setHeader('Content-Type', 'text/plain; charset=utf-8')
    res.end('Not Found')
    return
  }
  const ext = path.extname(filePath).toLowerCase()
  res.statusCode = 200
  res.setHeader('Content-Type', MIME[ext] || 'application/octet-stream')
  fs.createReadStream(filePath).pipe(res)
})

server.listen(PORT, '127.0.0.1', () => {
  console.log('择校口碑站本地联调服务已启动：http://127.0.0.1:' + PORT)
  console.log('知乎密钥已配置：' + (workerEnv.ZHIHU_API_KEY ? '是' : '否（将回退预置数据）'))
  console.log('DeepSeek 密钥已配置：' + (workerEnv.DEEPSEEK_API_KEY ? '是' : '否（将降级原文摘录）'))
})
