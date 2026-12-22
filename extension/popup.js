async function initSettings() {
  const res = await chrome.storage.local.get('downloadParts');
  const saved = Number(res.downloadParts);
  if ([1, 2, 4, 6, 8].includes(saved)) {
    currentParts = saved;
  }
  updateThreadUI();
}

for (const btn of threadBtns) {
  btn.addEventListener('click', async () => {
    currentParts = Number(btn.dataset.parts);
    updateThreadUI();
    await chrome.storage.local.set({ downloadParts: currentParts });
    setStatus(
      currentParts === 1
        ? 'Đã chọn tải 1 luồng duy nhất (không chia nhỏ)'
        : `Đã chọn tải song song ${currentParts} phần`
    );
  });
}
