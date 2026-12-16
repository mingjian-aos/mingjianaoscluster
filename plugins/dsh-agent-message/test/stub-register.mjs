/** 在进程内注册上面的 resolve 钩子（node --import 这个文件即可）。 */
import { register } from 'node:module'

register(new URL('./stub-loader.mjs', import.meta.url).href)
