// Night City Cyberpunk HUD Context Menu — replaces the bright native Windows popup when you right-click Capri.
// Supports cascading hover submenus, checkboxes, radios, hotkeys, and live inline sliders.

export class CyberMenu {
  constructor({ root, host, voice, onToggle }) {
    this.root = root;
    this.host = host;
    this.voice = voice;
    this.onToggle = onToggle || (() => {});
    this.visible = false;
    this.panels = []; // stack of open submenu DOM nodes [rootPanel, sub1, sub2...]
    this.openPath = []; // labels of open submenus so live checkbox/radio updates preserve open submenus
    this.anchor = { x: 100, y: 100 };
    this.sliderTimer = null;

    this.root.addEventListener('mousedown', (e) => {
      if (e.target === this.root) {
        e.preventDefault();
        e.stopPropagation();
        this.close();
      }
    });
    this.root.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (e.target === this.root) this.close();
    });
    window.addEventListener('keydown', (e) => {
      if (this.visible && e.key === 'Escape') {
        e.preventDefault();
        this.close();
      }
    });
    window.addEventListener('blur', () => {
      if (this.visible) this.close();
    });
  }

  async open(point = null) {
    const data = await this.host.getMenuModel().catch(() => null);
    if (!data?.items?.length) {
      this.host.openMenu();
      return;
    }
    this.anchor = {
      x: Math.round(point?.x ?? innerWidth * 0.5),
      y: Math.round(point?.y ?? innerHeight * 0.5),
    };
    this.openPath = [];
    this.visible = true;
    this.root.hidden = false;
    this.onToggle(true);
    this.voice?.play('blip');
    this.renderRoot(data.items);
  }

  close() {
    if (!this.visible) return;
    this.visible = false;
    this.panels = [];
    this.openPath = [];
    this.root.replaceChildren();
    this.root.hidden = true;
    this.onToggle(false);
  }

  clearFromDepth(depth) {
    while (this.panels.length > depth) {
      const node = this.panels.pop();
      node?.remove();
    }
    this.openPath = this.openPath.slice(0, Math.max(0, depth - 1));
  }

  renderRoot(items) {
    this.clearFromDepth(0);
    const panel = this.buildPanel(items, 0);
    this.root.appendChild(panel);
    this.panels.push(panel);
    this.placePanel(panel, this.anchor.x, this.anchor.y, null);
  }

  buildPanel(items, depth) {
    const wrap = document.createElement('div');
    wrap.className = 'cmenu';
    wrap.dataset.depth = String(depth);

    const inner = document.createElement('div');
    inner.className = 'cmenu__plate';
    wrap.appendChild(inner);

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.type === 'separator') {
        const sep = document.createElement('div');
        sep.className = 'cmenu__sep';
        inner.appendChild(sep);
        continue;
      }

      // Header row (first disabled item on root)
      if (depth === 0 && i === 0 && !item.enabled) {
        const hdr = document.createElement('div');
        hdr.className = 'cmenu__header';
        const dot = document.createElement('span');
        dot.className = 'cmenu__dot';
        const txt = document.createElement('span');
        txt.textContent = item.label.toUpperCase();
        hdr.append(dot, txt);
        inner.appendChild(hdr);
        continue;
      }

      // Live inline slider row!
      if (item.type === 'slider') {
        const row = document.createElement('div');
        row.className = 'cmenu__slider';
        const top = document.createElement('div');
        top.className = 'cmenu__slider-head';
        const lbl = document.createElement('span');
        lbl.textContent = item.label;
        const valEl = document.createElement('b');
        valEl.className = 'cmenu__slider-val';
        valEl.textContent = `${item.value}${item.unit || '%'}`;
        top.append(lbl, valEl);

        const input = document.createElement('input');
        input.type = 'range';
        input.className = 'cmenu__range';
        input.min = String(item.min);
        input.max = String(item.max);
        input.step = String(item.step || 1);
        input.value = String(item.value);
        input.addEventListener('mouseenter', () => this.clearFromDepth(depth + 1));
        input.addEventListener('input', (e) => {
          const v = Number(e.target.value);
          valEl.textContent = `${v}${item.unit || '%'}`;
          clearTimeout(this.sliderTimer);
          this.sliderTimer = setTimeout(() => {
            this.host.runMenuAction(item.id, v).catch(() => {});
          }, 55);
        });
        input.addEventListener('change', (e) => {
          clearTimeout(this.sliderTimer);
          this.host.runMenuAction(item.id, Number(e.target.value)).catch(() => {});
        });

        row.append(top, input);
        inner.appendChild(row);
        continue;
      }

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cmenu__item';
      if (!item.enabled) btn.disabled = true;
      if (item.type === 'submenu') btn.classList.add('has-sub');
      if (item.checked) btn.classList.add('is-checked');

      // Left state indicator (checkbox / radio)
      if (item.type === 'checkbox' || item.type === 'radio') {
        const mark = document.createElement('span');
        mark.className = `cmenu__mark is-${item.type}`;
        mark.textContent = item.type === 'checkbox' ? (item.checked ? '■' : '□') : (item.checked ? '◆' : '◇');
        btn.appendChild(mark);
      }

      const label = document.createElement('span');
      label.className = 'cmenu__label';
      label.textContent = item.label;
      btn.appendChild(label);

      if (item.accelerator) {
        const acc = document.createElement('span');
        acc.className = 'cmenu__acc';
        acc.textContent = item.accelerator.replace('Ctrl+', 'CTRL+').replace('Alt+', 'ALT+');
        btn.appendChild(acc);
      }

      if (item.type === 'submenu') {
        const arrow = document.createElement('span');
        arrow.className = 'cmenu__arrow';
        arrow.textContent = '▸';
        btn.appendChild(arrow);

        const openSub = () => {
          if (!item.enabled || !item.submenu?.length) return;
          for (const sib of inner.querySelectorAll('.cmenu__item.is-open')) sib.classList.remove('is-open');
          btn.classList.add('is-open');
          this.clearFromDepth(depth + 1);
          this.openPath[depth] = item.label;
          const subPanel = this.buildPanel(item.submenu, depth + 1);
          this.root.appendChild(subPanel);
          this.panels.push(subPanel);
          const r = btn.getBoundingClientRect();
          this.placePanel(subPanel, r.right + 4, r.top - 4, r);
        };
        btn.addEventListener('mouseenter', openSub);
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          openSub();
        });
      } else {
        btn.addEventListener('mouseenter', () => {
          for (const sib of inner.querySelectorAll('.cmenu__item.is-open')) sib.classList.remove('is-open');
          this.clearFromDepth(depth + 1);
        });
        btn.addEventListener('click', async (e) => {
          e.stopPropagation();
          if (!item.enabled) return;
          const keepOpen = item.type === 'checkbox' || item.type === 'radio';
          this.voice?.play('tick');
          const nextVal = item.type === 'checkbox' ? !item.checked : true;
          if (!keepOpen) this.close();
          const res = await this.host.runMenuAction(item.id, nextVal).catch(() => null);
          if (keepOpen && this.visible && res?.items) {
            this.refreshInPlace(res.items);
          }
        });
      }

      inner.appendChild(btn);
    }

    return wrap;
  }

  // Re-renders open panels in place after toggling a checkbox or radio so state updates live without closing
  refreshInPlace(rootItems) {
    const savedPath = [...this.openPath];
    this.renderRoot(rootItems);
    let curItems = rootItems;
    for (let d = 0; d < savedPath.length; d++) {
      const targetLabel = savedPath[d];
      const match = (curItems || []).find((it) => it.type === 'submenu' && it.label === targetLabel);
      if (!match?.submenu?.length) break;
      const hostPanel = this.panels[d];
      const btn = [...hostPanel.querySelectorAll('.cmenu__item.has-sub')].find(
        (b) => b.querySelector('.cmenu__label')?.textContent === targetLabel,
      );
      if (!btn) break;
      btn.classList.add('is-open');
      this.openPath[d] = targetLabel;
      const subPanel = this.buildPanel(match.submenu, d + 1);
      this.root.appendChild(subPanel);
      this.panels.push(subPanel);
      const r = btn.getBoundingClientRect();
      this.placePanel(subPanel, r.right + 4, r.top - 4, r);
      curItems = match.submenu;
    }
  }

  placePanel(panel, x, y, parentRect) {
    panel.style.left = '0px';
    panel.style.top = '0px';
    const rect = panel.getBoundingClientRect();
    const pad = 10;
    let left = x;
    let top = y;

    if (parentRect) {
      // Flip submenu to left side if it overflows right edge
      if (left + rect.width > innerWidth - pad) {
        left = parentRect.left - rect.width - 4;
      }
      if (left < pad) left = pad;
    } else {
      if (left + rect.width > innerWidth - pad) left = innerWidth - rect.width - pad;
      if (left < pad) left = pad;
    }

    if (top + rect.height > innerHeight - pad) top = innerHeight - rect.height - pad;
    if (top < pad) top = pad;

    panel.style.left = `${Math.round(left)}px`;
    panel.style.top = `${Math.round(top)}px`;
  }
}
