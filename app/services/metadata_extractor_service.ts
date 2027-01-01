import axios from 'axios'
import * as cheerio from 'cheerio'
import http from 'node:http'
import https from 'node:https'
import dns from 'node:dns'
import crypto from 'node:crypto'
import redis from '@adonisjs/redis/services/main'
import type { UrlData } from '#interfaces/bookmarks'

const IMAGE_META_KEYS = [
  'og:image',
  'og:image:url',
  'og:image:secure_url',
  'twitter:image',
  'twitter:image:src',
  'image',
]

export default class MetadataExtractorService {
  private readonly CACHE_TTL_SECONDS = 60 * 60 * 24
  private readonly USER_AGENT =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36'

  private readonly httpAgent: http.Agent
  private readonly httpsAgent: https.Agent

  constructor() {
    this.httpAgent = new http.Agent({ lookup: this.ssrfSafeLookup })
    this.httpsAgent = new https.Agent({ lookup: this.ssrfSafeLookup })
  }

  async extract(targetUrl: string): Promise<UrlData> {
    this.validateUrl(targetUrl)
    const cacheKey = `metadata:${crypto.createHash('sha256').update(targetUrl).digest('hex')}`

    try {
      const cached = await redis.get(cacheKey)
      if (cached) return JSON.parse(cached) as UrlData
    } catch (error) {
      console.error('Redis cache GET failed:', error)
    }

    const metadata = await this.extractWithAxios(targetUrl)

    try {
      await redis.set(cacheKey, JSON.stringify(metadata), 'EX', this.CACHE_TTL_SECONDS)
    } catch (error) {
      console.error('Redis cache SET failed:', error)
    }

    return metadata
  }

  async extractWithAxios(targetUrl: string): Promise<UrlData> {
    try {
      const response = await axios.get(targetUrl, {
        httpAgent: this.httpAgent,
        httpsAgent: this.httpsAgent,
        headers: {
          'User-Agent': this.USER_AGENT,
          'Accept': 'text/html,application/xhtml+xml',
          'Accept-Language': 'en-US,en;q=0.9',
        },
        timeout: 15000,
        maxContentLength: 5 * 1024 * 1024,
        responseType: 'text',
      })

      const $ = cheerio.load(response.data)

      const parsedUrl = new URL(targetUrl)
      const hostname = parsedUrl.hostname
      const baseUrl = this.resolveUrl($('base[href]').first().attr('href'), targetUrl) ?? targetUrl

      return {
        title:
          $('meta[property="og:title"]').attr('content') ||
          $('meta[name="twitter:title"]').attr('content') ||
          $('title').text() ||
          hostname,
        description:
          $('meta[property="og:description"]').attr('content') ||
          $('meta[name="twitter:description"]').attr('content') ||
          $('meta[name="description"]').attr('content') ||
          null,
        coverImageUrl: this.extractCoverImageUrl($, baseUrl),
        url: $('meta[property="og:url"]').attr('content') || targetUrl,
        websiteName: $('meta[property="og:site_name"]').attr('content') || null,
        faviconUrl: this.extractFaviconUrl($, baseUrl),
        domain: hostname.replace('www.', ''),
      }
    } catch (error) {
      if (axios.isAxiosError(error)) {
        throw new Error(`Metadata extraction failed: ${error.message}`)
      }
      throw error
    }
  }

  private extractCoverImageUrl($: cheerio.CheerioAPI, baseUrl: string): string | null {
    const metadataByKey = new Map<string, string[]>()

    $('meta[property], meta[name], meta[itemprop]').each((_, element) => {
      const meta = $(element)
      const content = meta.attr('content')?.trim()
      if (!content) return

      for (const attribute of ['property', 'name', 'itemprop']) {
        const key = meta.attr(attribute)?.trim().toLowerCase()
        if (!key || !IMAGE_META_KEYS.includes(key)) continue

        const values = metadataByKey.get(key) ?? []
        values.push(content)
        metadataByKey.set(key, values)
      }
    })

    const candidates = IMAGE_META_KEYS.flatMap((key) => metadataByKey.get(key) ?? [])

    $('link[rel][href]').each((_, element) => {
      const link = $(element)
      const rel = link.attr('rel')?.toLowerCase().split(/\s+/) ?? []
      const href = link.attr('href')?.trim()
      if (href && rel.includes('image_src')) candidates.push(href)
    })

    $('img[itemprop][src]').each((_, element) => {
      const image = $(element)
      const itemprop = image.attr('itemprop')?.toLowerCase().split(/\s+/) ?? []
      const src = image.attr('src')?.trim()
      if (src && itemprop.includes('image')) candidates.push(src)
    })

    $('script[type]').each((_, element) => {
      const script = $(element)
      const type = script.attr('type')?.split(';')[0].trim().toLowerCase()
      if (type !== 'application/ld+json') return

      try {
        candidates.push(...this.getStructuredImageCandidates(JSON.parse(script.text())))
      } catch {
        // Ignore malformed JSON-LD and continue with other image metadata.
      }
    })

    return this.firstResolvableUrl(candidates, baseUrl)
  }

  private getStructuredImageCandidates(value: unknown, isImageValue = false): string[] {
    if (typeof value === 'string') return isImageValue ? [value] : []
    if (Array.isArray(value)) {
      return value.flatMap((item) => this.getStructuredImageCandidates(item, isImageValue))
    }
    if (!value || typeof value !== 'object') return []

    const candidates: string[] = []
    for (const [key, nestedValue] of Object.entries(value)) {
      const normalizedKey = key.toLowerCase()

      if (
        isImageValue &&
        (normalizedKey === 'url' || normalizedKey === 'contenturl') &&
        typeof nestedValue === 'string'
      ) {
        candidates.push(nestedValue)
      } else {
        candidates.push(
          ...this.getStructuredImageCandidates(nestedValue, normalizedKey === 'image')
        )
      }
    }

    return candidates
  }

  private extractFaviconUrl($: cheerio.CheerioAPI, baseUrl: string): string | null {
    const candidates: { url: string; relationPriority: number; size: number }[] = []

    $('link[rel][href]').each((_, element) => {
      const link = $(element)
      const relations = link.attr('rel')?.toLowerCase().split(/\s+/) ?? []
      const relationPriority = relations.includes('icon')
        ? 3
        : relations.includes('apple-touch-icon-precomposed') ||
            relations.includes('apple-touch-icon')
          ? 2
          : relations.includes('mask-icon')
            ? 1
            : 0
      const href = link.attr('href')?.trim()
      if (relationPriority === 0 || !href) return

      const url = this.resolveUrl(href, baseUrl)
      if (!url) return

      const sizes = link.attr('sizes')?.toLowerCase().split(/\s+/) ?? []
      const size = sizes.reduce((largest, value) => {
        if (value === 'any') return Number.MAX_SAFE_INTEGER

        const dimensions = value.match(/^(\d+)x(\d+)$/)
        if (!dimensions) return largest

        return Math.max(largest, Number(dimensions[1]) * Number(dimensions[2]))
      }, 0)

      candidates.push({ url, relationPriority, size })
    })

    candidates.sort((a, b) => b.relationPriority - a.relationPriority || b.size - a.size)

    return candidates[0]?.url ?? this.resolveUrl('/favicon.ico', baseUrl)
  }

  private firstResolvableUrl(candidates: string[], baseUrl: string): string | null {
    for (const candidate of candidates) {
      const url = this.resolveUrl(candidate, baseUrl)
      if (url) return url
    }

    return null
  }

  private ssrfSafeLookup = (
    hostname: string,
    options: dns.LookupOptions,
    callback: (err: NodeJS.ErrnoException | null, address: any, family: any) => void
  ): void => {
    dns.lookup(hostname, options, (err, addresses, family) => {
      if (err) return callback(err, addresses, family)

      const isAll = options && options.all

      if (isAll) {
        const addrs = addresses as dns.LookupAddress[]
        for (const addr of addrs) {
          if (this.isPrivateIP(addr.address)) {
            const securityErr = new Error(
              `SSRF Blocked: Private IP (${addr.address})`
            ) as NodeJS.ErrnoException
            securityErr.code = 'ECONNREFUSED'
            return callback(securityErr, addresses, family)
          }
        }
      } else {
        // Handle String response: '104.244.42.1'
        const ip = addresses as string
        if (this.isPrivateIP(ip)) {
          const securityErr = new Error(`SSRF Blocked: Private IP (${ip})`) as NodeJS.ErrnoException
          securityErr.code = 'ECONNREFUSED'
          return callback(securityErr, addresses, family)
        }
      }

      callback(null, addresses, family)
    })
  }

  private isPrivateIP(ip: string): boolean {
    const parts = ip.split('.').map(Number)
    if (parts.length !== 4) return false

    return (
      parts[0] === 10 ||
      parts[0] === 127 ||
      parts[0] === 0 ||
      (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
      (parts[0] === 192 && parts[1] === 168) ||
      (parts[0] === 169 && parts[1] === 254)
    )
  }

  private validateUrl(urlString: string): void {
    try {
      const parsed = new URL(urlString)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('Only HTTP/HTTPS protocols are allowed.')
      }
    } catch {
      throw new Error('Invalid URL provided.')
    }
  }

  private resolveUrl(parsedPath: string | undefined | null, baseUrl: string): string | null {
    if (!parsedPath) return null

    try {
      const url = new URL(parsedPath.trim(), baseUrl)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
      return url.href
    } catch {
      return null
    }
  }
}
