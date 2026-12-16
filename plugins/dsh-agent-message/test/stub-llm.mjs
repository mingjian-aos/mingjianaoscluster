/** 离线测试用 stub：消息对象原样带回（生产实现会包成 user/message）。 */
export function createUserMessage(message) {
  return { ...message, stub: 'createUserMessage' }
}
