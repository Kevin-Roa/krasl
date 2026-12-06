import { languagePlugins } from '../../language-plugins.js'

let pending: Promise<typeof import('@krasl/krasl/browser')> | undefined

export function loadPlaygroundCompiler() {
  return pending ??= import('@krasl/krasl/browser').then(browser => {
    browser.configure({ languagePlugins })
    return browser
  }).catch(error => {
    pending = undefined
    throw error
  })
}
