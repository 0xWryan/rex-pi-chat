// UI labels are resolved once, before Ink builds static menus. Never translate
// user text, model output, file names or the serialized session protocol.
const args = process.argv.slice(2);
const index = args.findIndex(arg => arg === '--lang' || arg.startsWith('--lang='));
const selected = index < 0 ? process.env.PI_CHAT_LANG : args[index] === '--lang' ? args[index + 1] : args[index]!.slice(7);
export const language = selected === 'en' ? 'en' : 'zh-CN';

export function tr(zh: string, en: string): string {
  return language === 'en' ? en : zh;
}
