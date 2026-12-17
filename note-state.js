function createNoteState(button, owner, changed) {
  let revision, key, readAt = 0, present = false;
  function render() {
    button.hidden = !present || (readAt > 0 && Date.now() - readAt >= 300000);
    button.style.opacity = readAt ? '.45' : '1';
    changed();
  }
  setInterval(() => { if (present && readAt && !button.hidden) render(); }, 1000);
  return {
    update(image, nextRevision, id = owner) {
      const nextKey = 'deskbuddy-note-read-' + id;
      if (revision === nextRevision && key === nextKey) return;
      key = nextKey;
      revision = nextRevision;
      present = !!image;
      let saved;
      try { saved = JSON.parse(localStorage.getItem(key)); } catch {}
      readAt = saved?.revision === revision ? saved.at : 0;
      render();
    },
    read() {
      if (!readAt) {
        readAt = Date.now();
        localStorage.setItem(key, JSON.stringify({revision, at: readAt}));
      }
      render();
    }
  };
}
