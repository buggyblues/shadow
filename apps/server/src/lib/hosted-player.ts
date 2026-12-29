import { extname } from 'node:path'
import { invalidFile } from './hosted-app-contract'

const types: Record<string, string> = {
  html: 'text/html',
  htm: 'text/html',
  js: 'text/javascript',
  mjs: 'text/javascript',
  css: 'text/css',
  json: 'application/json',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  avif: 'image/avif',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  mp4: 'video/mp4',
  webm: 'video/webm',
  glb: 'model/gltf-binary',
}

export const playerHeaders = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'private, no-store',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Permissions-Policy':
    'camera=(), microphone=(), geolocation=(), payment=(), usb=(), display-capture=(), clipboard-read=(), clipboard-write=()',
  'Content-Security-Policy': [
    'sandbox allow-scripts',
    "default-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'self'",
    "script-src 'unsafe-inline' blob:",
    "style-src 'unsafe-inline' blob:",
    'img-src data: blob:',
    'font-src data: blob:',
    'media-src data: blob:',
    "worker-src 'none'",
    "connect-src 'none'",
  ].join('; '),
}

// Materialize relative static resources inside the opaque frame. No bearer URLs,
// object store paths, cookie bridge, server-side JS execution or network proxy.
// The bootstrap receives only base64 and validated relative filenames.
const bootstrap = String.raw`(function (entry,files){
  const base='https://package.invalid/'
  const paths=new Map(),text=new Map()
  const resolve=(path,from)=>{
    if(!path||path[0]==='#'||/^(?:[a-z]+:|\/\/)/i.test(path))return path
    try {
      const url=new URL(path,base+from)
      if(url.origin!=='https://package.invalid')return path
      return paths.get(decodeURIComponent(url.pathname.slice(1)))||path
    }catch{return path}
  }
  for(const [name,type,encoded] of files){
    const bin=Uint8Array.from(atob(encoded),c=>c.charCodeAt(0))
    if(name===entry||type==='text/css')text.set(name,new TextDecoder().decode(bin))
    else paths.set(name,URL.createObjectURL(new Blob([bin],{type})))
  }
  const css=(value,from)=>value.replace(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi,
      (whole,_,src)=>{const url=resolve(src,from);return url===src?whole:'url("'+url+'")'})
  for(const [name,body] of text)if(name!==entry)
      paths.set(name,URL.createObjectURL(new Blob([css(body,name)],{type:'text/css'})))
  const doc=new DOMParser().parseFromString(text.get(entry),'text/html')
  for(const tag of doc.querySelectorAll('base,meta[http-equiv],link:not([rel=stylesheet])'))tag.remove()
  for(const tag of doc.querySelectorAll('[src],link[href],[poster],[style],style')){
    for(const attr of ['src','href','poster']){
      if(tag.hasAttribute(attr))tag.setAttribute(attr,resolve(tag.getAttribute(attr),entry))
    }
    if(tag.hasAttribute('style'))tag.setAttribute('style',css(tag.getAttribute('style'),entry))
    if(tag.localName==='style')tag.textContent=css(tag.textContent,entry)
  }
  window.hostedAsset=path=>resolve(path,entry)
  document.open()
  document.write('<!doctype html>'+doc.documentElement.outerHTML)
  document.close()
})`
export function hostedDocument(entry: string, files: Map<string, Buffer>) {
  const html = files.get(entry)
  if (!html) invalidFile()
  if (files.size === 1) return html.toString('utf8')
  const packed = Array.from(files, ([name, body]) => [
    name,
    types[extname(name).slice(1).toLowerCase()],
    body.toString('base64'),
  ])
  const literal = JSON.stringify([entry, packed]).replaceAll('<', '\\u003c')
  return '<!doctype html><meta charset=utf-8><script>' + bootstrap + '(...' + literal + ')</script>'
}
