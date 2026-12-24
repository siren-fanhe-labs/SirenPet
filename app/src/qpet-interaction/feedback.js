import { dizzyLines as lines } from '../voice-presets.js';
export { lines };

export function createDizzyPopup(node) {
  const icon = node.querySelector('svg');
  const text = node.querySelector('span');
  let timer;

  return (event, options, message = lines[event]) => {
    clearTimeout(timer);
    if (!event || (!options.icon && !options.bubble)) {
      node.hidden = true;
      node.className = '';
      text.textContent = '';
      return;
    }
    node.hidden = false;
    icon.toggleAttribute('hidden', !options.icon);
    node.classList.toggle('down', ['faint', 'rest', 'again'].includes(event));
    if (event !== 'again') node.classList.toggle('resting', event === 'rest');
    text.textContent = options.bubble ? message : '';
    node.classList.toggle('speaking', options.bubble);
    if (!options.bubble) return;
    // 倒地期间文字先收起，仅保留小图标，直到动作结束。
    timer = setTimeout(() => {
      node.classList.remove('speaking');
      text.textContent = '';
      node.hidden = !options.icon;
    }, 2400);
  };
}
