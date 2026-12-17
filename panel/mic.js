// Asks for the microphone on a normal extension page. The permission belongs
// to the extension, so the side panel can use the microphone afterwards.

const status = document.getElementById('mic-status');

async function ask() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((track) => track.stop());
    status.textContent = 'Done. Close this tab and press Listen again in the side panel.';
    status.dataset.tone = 'ok';
    setTimeout(() => window.close(), 1500);
  } catch (err) {
    status.textContent = `Chrome did not allow the microphone (${err.message}). Click the icon in the address bar to allow it.`;
    status.dataset.tone = 'bad';
  }
}

document.getElementById('mic-ask').addEventListener('click', ask);
ask();
