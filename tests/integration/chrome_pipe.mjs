// Chrome's DevTools pipe keeps the debugging channel local to this process.
export function devTools(chrome, errors) {
  let id = 0
  let buffered = ''
  const pending = new Map()
  const close = error => {
    for (const callback of pending.values()) callback.reject(error)
    pending.clear()
  }
  chrome.on('error', close)
  chrome.stdio[3].on('error', close)
  chrome.stdio[4].on('error', close)
  chrome.on('exit', () => close(new Error('Chrome exited')))
  chrome.stdio[4].setEncoding('utf8').on('data', chunk => {
    buffered += chunk
    let end
    while ((end = buffered.indexOf('\0')) !== -1) {
      const message = JSON.parse(buffered.slice(0, end))
      buffered = buffered.slice(end + 1)
      if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.text)
      const callback = pending.get(message.id)
      if (callback) {
        pending.delete(message.id)
        if (message.error) callback.reject(new Error(message.error.message))
        else callback.resolve(message.result)
      }
    }
  })
  return (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const commandId = ++id
    const timer = setTimeout(() => {
      pending.delete(commandId)
      reject(new Error(`Chrome command timed out: ${method}`))
    }, 15000)
    pending.set(commandId, {
      resolve: result => { clearTimeout(timer); resolve(result) },
      reject: error => { clearTimeout(timer); reject(error) },
    })
    chrome.stdio[3].write(JSON.stringify({ id: commandId, method, params, sessionId }) + '\0')
  })
}
