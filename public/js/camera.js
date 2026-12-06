// Take a progress photo with the device camera. Works on phones and computers, and in the
// Quest browser once the "headset cameras" permission is allowed for the site. Resolves
// to a JPEG Blob, or null if the person closes it. Falls back to the file picker when the
// browser has no camera access.

export function hasCamera() {
  return !!navigator.mediaDevices?.getUserMedia;
}

export function takePhoto() {
  return new Promise((resolve, reject) => {
    const dlg = document.getElementById('camera-dialog');
    const video = dlg.querySelector('video');
    const msg = dlg.querySelector('.camera-msg');
    let stream = null;
    let facing = 'environment';

    const stop = () => { stream?.getTracks().forEach((t) => t.stop()); stream = null; };
    const finish = (value) => {
      stop();
      dlg.querySelector('.snap').onclick = dlg.querySelector('.flip').onclick = dlg.querySelector('.cancel').onclick = null;
      dlg.onclose = null;
      if (dlg.open) dlg.close();
      resolve(value);
    };

    async function start() {
      stop();
      msg.textContent = 'Starting the camera…';
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: facing }, width: { ideal: 2560 }, height: { ideal: 1920 } },
          audio: false,
        });
        video.srcObject = stream;
        await video.play();
        msg.textContent = 'Fit the whole canvas in the frame.';
      } catch (e) {
        msg.textContent = e.name === 'NotAllowedError'
          ? 'Camera access was blocked. Allow it in the browser (on Quest: the lock icon by the address, then Headset cameras), or use Upload a photo.'
          : 'No camera is available here. Use Upload a photo instead.';
      }
    }

    dlg.querySelector('.snap').onclick = () => {
      if (!stream || !video.videoWidth) return;
      const c = document.createElement('canvas');
      c.width = video.videoWidth; c.height = video.videoHeight;
      c.getContext('2d').drawImage(video, 0, 0);
      c.toBlob((b) => (b ? finish(b) : reject(new Error('Could not take the photo.'))), 'image/jpeg', 0.9);
    };
    dlg.querySelector('.flip').onclick = () => { facing = facing === 'environment' ? 'user' : 'environment'; start(); };
    dlg.querySelector('.cancel').onclick = () => finish(null);
    dlg.onclose = () => finish(null);
    dlg.showModal();
    start();
  });
}
