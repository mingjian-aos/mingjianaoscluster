/** 只把宿主包名映射到本地 stub，其余交给默认解析。 */
export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@deepseek-ai/dsh-tools') {
    return { url: new URL('./stub-tools.mjs', import.meta.url).href, shortCircuit: true, format: 'module' }
  }
  if (specifier === '@deepseek-ai/dsh-llm') {
    return { url: new URL('./stub-llm.mjs', import.meta.url).href, shortCircuit: true, format: 'module' }
  }
  if (specifier === '@deepseek-ai/dsh-agent') {
    return { url: new URL('./stub-dsh-agent.mjs', import.meta.url).href, shortCircuit: true, format: 'module' }
  }
  return nextResolve(specifier, context)
}
