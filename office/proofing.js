; // Loaded after the Word SDK in a writable, local document. Keep the SDK's
// tokenizer, spelling marks, context menu, undo and editing restrictions.
(() => {
  'use strict';

  // Common typos for installations without an English system dictionary.
  // Unknown words are never treated as errors by this limited fallback.
  const typos = new Map(Object.entries({
    teh: 'the', thier: 'their', thers: 'theirs', thsi: 'this', tihs: 'this',
    taht: 'that', adn: 'and', wiht: 'with', waht: 'what', wehn: 'when',
    becuase: 'because', becouse: 'because', beacuse: 'because', recieve: 'receive',
    recive: 'receive', recieved: 'received', adress: 'address', addres: 'address',
    accomodate: 'accommodate', acheive: 'achieve', beleive: 'believe',
    definately: 'definitely', definetely: 'definitely', differnt: 'different',
    enviroment: 'environment', goverment: 'government', seperate: 'separate',
    occured: 'occurred', occurrance: 'occurrence', neccessary: 'necessary',
    neccessery: 'necessary', neccesary: 'necessary', succesful: 'successful',
    sucessful: 'successful', buisness: 'business', calandar: 'calendar',
    langauge: 'language', grammer: 'grammar', sentance: 'sentence',
    writting: 'writing', writen: 'written', exampel: 'example', exmple: 'example',
    mispelled: 'misspelled', misspeled: 'misspelled', mispelt: 'misspelt',
    misspeling: 'misspelling', mispelling: 'misspelling', speeling: 'spelling',
    speling: 'spelling', spellling: 'spelling', cheker: 'checker', chekc: 'check',
    documnt: 'document', documnet: 'document', docment: 'document', docuemnt: 'document',
    paragaph: 'paragraph', offcie: 'office', ofice: 'office', helllo: 'hello',
    helo: 'hello', hellp: 'hello', wrold: 'world', wrld: 'world', wolrd: 'world',
    worlld: 'world', eror: 'error', corect: 'correct', incorect: 'incorrect',
    copyrigth: 'copyright', imporant: 'important', infomation: 'information',
    mesage: 'message', begining: 'beginning', tommorow: 'tomorrow', tomorow: 'tomorrow'
  }));
  function correction(word) {
    const value = typos.get(word.toLowerCase());
    if (!value || word === word.toLowerCase()) return value;
    return word === word.toUpperCase() ? value.toUpperCase() : value[0].toUpperCase() + value.slice(1);
  }

  async function query(op, lang, words) {
    const response = await fetch('/vault-proofing', {
      method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json', 'X-Vault-Proofing': '1' },
      body: JSON.stringify({ op, lang, words })
    });
    if (!response.ok) throw Error('proofing unavailable');
    const values = await response.json();
    if (!Array.isArray(values) || (op === 'spell' && values.length !== words.length) ||
        values.some(v => typeof v !== (op === 'spell' ? 'boolean' : 'string'))) throw Error('invalid reply');
    return values;
  }

  const proto = Asc.asc_docs_api.prototype;
  const setSpellCheck = proto.asc_setSpellCheck;
  proto.asc_setSpellCheck = function (enabled) {
    const restart = enabled && this.WordControl?.m_oLogicDocument?.Spelling?.Use === false;
    setSpellCheck.call(this, enabled);
    if (restart) this.asc_restartCheckSpelling();
  };
  proto._coSpellCheckInit = function () {
    const api = this;
    const model = () => api.WordControl?.m_oLogicDocument;
    const languages = new Map();
    const pending = new Map();
    const normalize = name => name.replaceAll('_', '-').toLowerCase();
    let failed = false, limited = false, skipped = false, reviewing = false;
    const ready = query('languages').catch(() => []).then(installed => {
      const names = new Map(installed.map(name => [normalize(name), name]));
      for (const [locale, id] of Object.entries(Asc.g_oLcidNameToIdMap)) {
        const name = normalize(locale);
        const lang = names.get(name) || names.get(name.split('-')[0]);
        if (lang || /^en(-|$)/.test(name)) languages.set(+id, lang || '');
      }
      if (api.SpellCheckApi !== service) return;
      api.sendEvent('asc_onSpellCheckInit', [...languages.keys()].map(String));
      if (model()?.Spelling) api.asc_restartCheckSpelling();
    });

    // The SDK queues many paragraphs in the same tick. Deduplicate words and
    // send at most 128 per request, without paragraph text or document IDs.
    function check(lang, word) {
      if (!pending.has(lang)) {
        const batch = new Map();
        pending.set(lang, batch);
        queueMicrotask(async () => {
          pending.delete(lang);
          const words = [...batch.keys()];
          for (let i = 0; i < words.length; i += 128) {
            const part = words.slice(i, i + 128);
            let result;
            try { result = await query('spell', lang, part); }
            catch { failed = true; }
            part.forEach((word, j) => batch.get(word).resolve(result?.[j] ?? true));
          }
        });
      }
      const batch = pending.get(lang);
      if (!batch.has(word)) {
        const item = {};
        item.promise = new Promise(resolve => { item.resolve = resolve; });
        batch.set(word, item);
      }
      return batch.get(word).promise;
    }

    const service = api.SpellCheckApi = {
      disconnect() { languages.clear(); },
      restart() { api.asc_restartCheckSpelling(); },
      checkDictionary(id) {
        if (model()?.Spelling?.Use === false && !reviewing) return false;
        if (languages.size && !languages.has(+id)) skipped = true;
        return languages.has(+id);
      },
      async spellCheck(packet) {
        const suggest = packet.type === 'suggest';
        const result = await Promise.all(packet.usrWords.map(async (word, i) => {
          const lang = languages.get(+packet.usrLang[i]);
          if (lang == null || !word || word.length > 64 || /\s|\p{Cc}/u.test(word)) return suggest ? [] : true;
          if (!lang) {
            limited = true;
            const fix = correction(word);
            return suggest ? (fix ? [fix] : []) : !fix;
          }
          if (!suggest) return check(lang, word);
          try { return await query('suggest', lang, [word]); }
          catch { failed = true; return []; }
        }));
        if (api.SpellCheckApi === service) api.SpellCheck_CallBack({
          ...packet, [suggest ? 'usrSuggest' : 'usrCorrect']: result
        });
      }
    };

    const t = (cn, tw, en) => {
      const lang = window.Common?.Locale?.getCurrentLanguage() || navigator.language;
      return /^zh[-_](tw|hk|hant)/i.test(lang) ? tw : /^zh/i.test(lang) ? cn : en;
    };
    const title = t('拼写检查', '拼字檢查', 'Spelling');
    async function review() {
      const doc = model(), manager = doc?.Spelling;
      if (!manager || reviewing || [...document.querySelectorAll('dialog[open], .modal-dlg')].some(el => el.getClientRects().length)) return;
      reviewing = true;
      const dialog = document.createElement('dialog');
      dialog.id = 'vault-proofing';
      dialog.setAttribute('aria-label', title);
      dialog.innerHTML = '<strong></strong><p role="status"></p><section></section><small></small><footer></footer>';
      dialog.querySelector('strong').textContent = title;
      const status = dialog.querySelector('p'), actions = dialog.querySelector('section');
      function button(parent, name, fn) {
        const b = document.createElement('button');
        b.textContent = name;
        b.type = 'button';
        b.onclick = fn;
        parent.append(b);
      }
      button(dialog.querySelector('footer'), t('关闭', '關閉', 'Close'), () => dialog.close());
      const current = api.asc_IsSpellCheckCurrentWord();
      dialog.onclose = () => {
        reviewing = false;
        api.asc_putSpellCheckCurrentWord(current);
        api.asc_enableKeyEvents(true);
        dialog.remove();
      };
      document.body.append(dialog);
      api.asc_enableKeyEvents(false);
      api.asc_putSpellCheckCurrentWord(true);
      dialog.showModal();
      const busy = t('正在检查…', '正在檢查…', 'Checking…');
      status.textContent = busy;
      await ready;
      if (!dialog.open) return;
      if (!manager.Use || failed) {
        failed = false;
        api.asc_restartCheckSpelling();
      }
      let requested;
      function next() {
        if (!dialog.open) return;
        actions.replaceChildren();
        dialog.querySelector('small').textContent = [
          failed && t('系统拼写服务不可用。', '系統拼字服務無法使用。', 'System spelling service unavailable.'),
          limited && t('缺少英语词典，仅检查常见误拼。', '缺少英語詞典，僅檢查常見誤拼。', 'English dictionary missing. Checking common typos only.'),
          skipped && t('已跳过缺少词典的语言。', '已略過缺少詞典的語言。', 'Languages without a dictionary were skipped.')
        ].filter(Boolean).join(' ');
        if (!manager.IsOn() || doc.CanEdit?.() === false) {
          status.textContent = t('当前文档不允许校对。', '目前文件不允許校對。', 'Proofing is disabled for this document.');
          return;
        }
        manager.ContinueSpellCheck();
        for (const p of Object.values(manager.Paragraphs)) {
          const el = p.SpellChecker.Elements.find(e => e.IsWrong());
          if (!el || !p.IsUseInDocument()) continue;
          if (!el.GetVariants()) {
            if (requested !== el && !manager.IsWaitingParagraph(p)) {
              requested = el;
              p.SpellChecker.CheckVariants(el);
            }
            status.textContent = busy;
            return setTimeout(next, 100);
          }
          doc.RemoveSelection();
          p.StartSelectionFromCurPos();
          p.SetSelectionContentPos(el.GetStartPos(), el.GetEndPos(), false);
          p.SelectThisElement(1, true);
          doc.UpdateSelection();
          const item = { ParaId: p.GetId(), Word: el.GetWord(), Element: el };
          status.textContent = item.Word;
          for (const value of el.GetVariants()) {
            button(actions, value, () => { api.asc_replaceMisspelledWord(value, item); next(); });
          }
          button(actions, t('忽略一次', '略過一次', 'Ignore once'), () => { api.asc_ignoreMisspelledWord(item, false); next(); });
          button(actions, t('全部忽略', '全部略過', 'Ignore all'), () => { api.asc_ignoreMisspelledWord(item, true); next(); });
          return;
        }
        if (Object.keys(manager.WaitingParagraphs).length || (!manager.IsErrorsExceed() && Object.keys(manager.CheckPara).length)) {
          status.textContent = busy;
          return setTimeout(next, 100);
        }
        status.textContent = failed || manager.IsErrorsExceed()
          ? t('未能完成全部检查。', '未能完成全部檢查。', 'Some checks could not be completed.')
          : t('拼写检查完成。', '拼字檢查完成。', 'Spell check complete.');
      }
      next();
    }

    window.addEventListener('keydown', e => {
      if (e.key !== 'F7' || e.altKey || e.metaKey || e.ctrlKey || e.shiftKey || !model()) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      review();
    }, true);
    const style = document.createElement('style');
    style.textContent = '#vault-proofing{position:fixed;margin:auto 3vw auto auto;padding:16px;width:min(285px,94vw);max-height:90vh;' +
      'background:var(--background-normal);color:var(--text-normal);border:1px solid var(--border-divider);border-radius:6px;' +
      'box-shadow:0 8px 30px #0003;overflow:auto;overflow-wrap:anywhere;font-size:13px}' +
      '#vault-proofing::backdrop{background:transparent}#vault-proofing p{margin:14px 0;font-size:16px}' +
      '#vault-proofing button{font:inherit;background:none;color:inherit;cursor:pointer;padding:5px 9px;' +
      'margin:0 5px 6px 0;border-radius:3px;border:1px solid var(--border-regular-control)}' +
      '#vault-proofing button:hover{background:var(--highlight-button-hover)}#vault-proofing footer{text-align:right;margin-top:10px}';
    document.head.append(style);
    function mount() {
      const panel = document.getElementById('review-changes-panel');
      if (!panel || document.getElementById('vault-proofing-button')) return;
      const group = document.createElement('div');
      group.className = 'group';
      group.innerHTML = '<span class="btn-slot text x-huge" id="vault-proofing-button"></span>';
      panel.prepend(group);
      const button = new Common.UI.Button({
        cls: 'btn-toolbar x-huge icon-top', iconCls: 'toolbar__icon btn-ic-docspell',
        caption: title, hint: title + ' (F7)'
      });
      button.render(window.$(group.firstChild));
      button.on('click', review);
      observer.disconnect();
    }
    const observer = new MutationObserver(mount);
    observer.observe(document.body, { childList: true, subtree: true });
    mount();
  };
})();
