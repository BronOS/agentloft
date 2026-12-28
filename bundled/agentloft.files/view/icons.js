// The icons of agentloft's own set that the tree draws: strokes on 24 by 24.

const PATHS = {
  chevr: 'M9 6l6 6-6 6',
  file: 'M7 4h7l4 4v12H7zM14 4v4h4',
  folder: 'M4 7a2 2 0 012-2h3l2 2h7a2 2 0 012 2v8a2 2 0 01-2 2H6a2 2 0 01-2-2z',
  filePlus: 'M12 20H7V4h7l4 4v4M14 4v4h4M17 15v6M14 18h6',
  folderPlus: 'M12 19H6a2 2 0 01-2-2V7a2 2 0 012-2h3l2 2h7a2 2 0 012 2v3M18 14v6M15 17h6',
  dots: 'M6 12h.01M12 12h.01M18 12h.01',
  stack: 'M8 8h12v12H8zM4 16V4h12',
  list: 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01',
  pen: 'M4 20l4-1 11-11-3-3L5 16zM14 6l3 3',
  link: 'M10 14a4 4 0 006 0l3-3a4 4 0 00-6-6l-1 1M14 10a4 4 0 00-6 0l-3 3a4 4 0 006 6l1-1',
  download: 'M12 4v11M7 10l5 5 5-5M5 20h14',
  upload: 'M12 15V4M7 9l5-5 5 5M5 20h14',
  external: 'M14 4h6v6M20 4l-9 9M18 14v6H4V6h6',
  trash: 'M5 7h14M9 7V4h6v3M6 7l1 13h10l1-13',
}

const SVG = 'http://www.w3.org/2000/svg'

export function icon(name, className = '') {
  const svg = document.createElementNS(SVG, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('class', `al-i ${className}`.trim())
  const path = document.createElementNS(SVG, 'path')
  path.setAttribute('d', PATHS[name])
  svg.append(path)
  return svg
}
