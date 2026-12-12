import { runWorkbench } from '../lib/ruleWorkbench'

self.onmessage = (event: MessageEvent<Parameters<typeof runWorkbench>>) => {
  self.postMessage(runWorkbench(...event.data))
}
