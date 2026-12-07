// 只上传分流页 download.html。不读取、不修改任何 config.json，旧二维码的包路径保持原样
const { app, safeStorage } = require('electron')
const fs = require('fs')
const path = require('path')
const OSS = require('ali-oss')

/** 仓库根目录 */
const root = path.join(__dirname, '..')

/** 本地分流页 */
const pageFile = path.join(root, 'download.html')

// 裸跑 electron 脚本时 userData 会落到 Electron/，改成和正式应用同一目录
app.setName('oss-helper')

/**
 * 解密 stores.json 里的密钥
 * @param {unknown} packed
 * @returns {string}
 */
function openSecret(packed) {
  // 旧数据可能是明文字符串
  if (typeof packed === 'string') {
    return packed
  }

  /** 密文字段 */
  const enc = packed && typeof packed === 'object' ? String(packed.enc || '') : ''

  // 空密文就是没填
  if (!enc) {
    return ''
  }

  return safeStorage.decryptString(Buffer.from(enc, 'base64'))
}

/**
 * 应用真正用来放配置的目录。选过且目录还在就用那个，否则用 userData
 * @returns {string}
 */
function dataDir() {
  /** userData 里的目录指针，不跟配置目录走 */
  const pointer = path.join(app.getPath('userData'), 'settings.json')

  // 没选过目录
  if (!fs.existsSync(pointer)) {
    return app.getPath('userData')
  }

  try {
    /** 指针内容 */
    const data = JSON.parse(fs.readFileSync(pointer, 'utf8'))
    /** 用户选过的目录 */
    const picked = typeof data.dir === 'string' ? data.dir.trim() : ''

    // 目录被删了就回默认位置
    if (picked && fs.existsSync(picked) && fs.statSync(picked).isDirectory()) {
      return picked
    }
  } catch (err) {
    // 指针坏了不影响上传，回默认目录
    console.error('read pointer failed', err && err.message ? err.message : err)
  }

  return app.getPath('userData')
}

/**
 * 读本机 OSS Helper 保存的存储配置
 * @returns {{ accessKeyId: string, accessKeySecret: string, region: string, endpoint: string, bucket: string, domain: string, prefix: string }}
 */
function loadStore() {
  /** stores.json 路径 */
  const file = path.join(dataDir(), 'stores.json')

  // 没配过存储
  if (!fs.existsSync(file)) {
    throw new Error(`找不到 stores.json：${file}`)
  }

  console.log(`读取本机配置：${file}`)

  /** 磁盘 JSON */
  const data = JSON.parse(fs.readFileSync(file, 'utf8'))
  /** 列表 */
  const stores = Array.isArray(data.stores) ? data.stores : []
  /** 当前选中的那条，没有就取第一条 */
  const hit =
    stores.find((item) => item && item.id === data.active) ||
    stores.find((item) => item && item.id)

  // 一条都没有
  if (!hit) {
    throw new Error('stores.json 里没有 OSS 配置')
  }

  /** 明文密钥 */
  const accessKeySecret = openSecret(hit.accessKeySecret)

  // 密钥解不开或为空
  if (!accessKeySecret) {
    throw new Error('AccessKeySecret 为空，无法连 OSS')
  }

  return {
    accessKeyId: String(hit.accessKeyId || ''),
    accessKeySecret,
    region: String(hit.region || ''),
    endpoint: String(hit.endpoint || ''),
    bucket: String(hit.bucket || ''),
    domain: String(hit.domain || '').trim(),
    prefix: String(hit.prefix || '').trim().replace(/^\/+/, '')
  }
}

/**
 * 创建 OSS 客户端
 * @param {ReturnType<typeof loadStore>} store
 */
function createClient(store) {
  /** SDK 参数 */
  const options = {
    accessKeyId: store.accessKeyId,
    accessKeySecret: store.accessKeySecret,
    bucket: store.bucket,
    secure: true,
    timeout: 60 * 1000
  }

  // 填了 Endpoint 就按它连
  if (store.endpoint) {
    options.endpoint = store.endpoint
    options.cname = false
  } else {
    options.region = store.region
  }

  return new OSS(options)
}

app.whenReady().then(async () => {
  try {
    // 本地页不在就别连桶
    if (!fs.existsSync(pageFile)) {
      throw new Error(`本地没有 ${pageFile}`)
    }

    /** 本机保存的 OSS 配置 */
    const store = loadStore()
    /** OSS 客户端 */
    const client = createClient(store)
    /** 二维码实际打开的分流页。前缀空则在桶根 */
    const pageKey = `${store.prefix}download.html`

    console.log(`桶：${store.bucket}`)
    console.log(`配置前缀：${store.prefix || '(空，桶根)'}`)

    /** 桶里所有 download.html，旧二维码可能落在 apk/ 而不是当前前缀 */
    const pages = []
    /** 列举游标 */
    let marker = ''

    do {
      /** 这一页对象 */
      const page = await client.list({
        marker,
        'max-keys': 1000
      })
      /** 本页里的分流页 */
      const found = (page.objects || [])
        .map((item) => item.name)
        .filter((name) => name === 'download.html' || name.endsWith('/download.html'))

      pages.push(...found)
      marker = page.nextMarker || ''
    } while (marker)

    console.log(`找到分流页：${pages.length ? pages.join(' , ') : '(无)'}`)
    console.log('不修改任何 config.json')

    // 只看有哪些页，不写入
    if (process.argv.includes('--list')) {
      app.quit()
      return
    }

    /** 要覆盖的分流页：当前前缀那份，加上已经在桶里的同名页。旧二维码打开的就是这些 */
    const targets = [...new Set([pageKey, ...pages])]

    /** 公开域名 */
    const host = store.domain || `${store.bucket}.${store.region}.aliyuncs.com`

    for (const key of targets) {
      console.log(`上传：${key}`)
      await client.put(key, pageFile, {
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache'
        }
      })

      /** 上传后的对象信息 */
      const head = await client.head(key)
      /** 对象大小 */
      const size = head && head.res && head.res.headers ? head.res.headers['content-length'] : ''
      console.log(`已更新 ✓ ${key} size=${size}`)
      console.log(`页面：https://${host}/${key}?v=4`)
    }
  } catch (err) {
    console.error('失败：', err && err.message ? err.message : err)
    app.exit(1)
    return
  }

  app.quit()
})
