import init from './app.js';
// Tabs share the login cookie, but not the chats already in memory.
window.addEventListener('storage', event => {
    if (event.key === 'nako-login') location.reload();
});
try {
    await init();
    document.querySelector('#status').remove();
} catch (error) {
    document.querySelector('#status').textContent = String(error);
    console.error(error);
}
