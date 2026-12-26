// What the desktop app asks of Windows itself.
#define WIN32_LEAN_AND_MEAN
#define UNICODE
#define _UNICODE
#include <math.h>
#include <windows.h>
#include <aclapi.h>
#include <commdlg.h>
#include <io.h>
#include <objbase.h>
#include <shellapi.h>
#include <shlobj.h>
#include <mmsystem.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static wchar_t *wide(const uint8_t *p, size_t n) {
    if (n == 0 || n > 32000 || memchr(p, 0, n)) return NULL;
    wchar_t *w = calloc(n + 1, sizeof *w);
    if (w && MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)p, (int)n, w, (int)n) > 0) return w;
    free(w);
    return NULL;
}

static int64_t narrow(const wchar_t *w, uint8_t *into, size_t cap) {
    int n = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, w, -1, (char *)into, cap > INT_MAX ? INT_MAX : (int)cap, NULL, NULL);
    return n > 0 ? n - 1 : 0;
}

static TOKEN_USER *this_user(void) {
    HANDLE token = NULL; TOKEN_USER *me = NULL; DWORD size = 0;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return NULL;
    GetTokenInformation(token, TokenUser, NULL, 0, &size);
    if ((me = malloc(size)) && !GetTokenInformation(token, TokenUser, me, size, &size)) { free(me); me = NULL; }
    CloseHandle(token);
    return me;
}

static int may_read(PSID who, PSID me) { return who && IsValidSid(who) && (EqualSid(who, me) || IsWellKnownSid(who, WinLocalSystemSid) || IsWellKnownSid(who, WinBuiltinAdministratorsSid)); }

// Reads the list back from the disk. 1 only when it lets in nobody but this user, the system and administrators.
static int is_private(const wchar_t *path, PSID me) {
    PSECURITY_DESCRIPTOR about = NULL; PSID owner = NULL; ACL *list = NULL;
    if (GetNamedSecurityInfoW(path, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION, &owner, NULL, &list, NULL, &about) != ERROR_SUCCESS) return 0;
    // No list at all lets everyone in.
    int ok = list != NULL && may_read(owner, me);
    for (DWORD i = 0; ok && i < list->AceCount; i++) {
        ACE_HEADER *entry = NULL;
        if (!GetAce(list, i, (void **)&entry)) ok = 0;
        else if (entry->AceType == ACCESS_ALLOWED_ACE_TYPE) ok = may_read(&((ACCESS_ALLOWED_ACE *)entry)->SidStart, me);
        else if (entry->AceType != ACCESS_DENIED_ACE_TYPE) ok = 0;
    }
    LocalFree(about);
    return ok;
}

// The list names this user alone and takes nothing from the folders above. Files made in a folder get the same one.
static int make_private(const wchar_t *path, PSID me, int folder) {
    ACL *list = NULL; SECURITY_DESCRIPTOR about; int done = 0;
    EXPLICIT_ACCESSW only = { .grfAccessPermissions = FILE_ALL_ACCESS, .grfAccessMode = SET_ACCESS, .grfInheritance = folder ? SUB_CONTAINERS_AND_OBJECTS_INHERIT : NO_INHERITANCE };
    BuildTrusteeWithSidW(&only.Trustee, me);
    if (SetEntriesInAclW(1, &only, NULL, &list) != ERROR_SUCCESS) return 0;
    if (InitializeSecurityDescriptor(&about, SECURITY_DESCRIPTOR_REVISION) && SetSecurityDescriptorDacl(&about, TRUE, list, FALSE) && SetSecurityDescriptorControl(&about, SE_DACL_PROTECTED, SE_DACL_PROTECTED)) {
        SECURITY_ATTRIBUTES with = { sizeof with, &about, FALSE };
        if (folder && CreateDirectoryW(path, &with)) done = 1;
        else {
            // One that was there already gets the list too, and a folder passes it on to what is in it. A link to another place is refused.
            DWORD kind = GetFileAttributesW(path);
            done = kind != INVALID_FILE_ATTRIBUTES && !(kind & FILE_ATTRIBUTE_REPARSE_POINT) && !(kind & FILE_ATTRIBUTE_DIRECTORY) == !folder
                && SetNamedSecurityInfoW((wchar_t *)path, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, NULL, NULL, list, NULL) == ERROR_SUCCESS;
        }
    }
    LocalFree(list);
    return done && is_private(path, me);
}

int32_t nako_windows_make_private(const uint8_t *at, size_t n, int32_t folder) {
    wchar_t *path = wide(at, n);
    TOKEN_USER *me = this_user();
    int ok = path && me && make_private(path, me->User.Sid, folder);
    free(me); free(path);
    return ok;
}

int32_t nako_windows_is_private(const uint8_t *at, size_t n) {
    wchar_t *path = wide(at, n);
    TOKEN_USER *me = this_user();
    int ok = path && me && is_private(path, me->User.Sid);
    free(me); free(path);
    return ok;
}

// Without a console, what goes wrong has nowhere to be printed. Blood's own crash notes go here too.
int32_t nako_windows_start_log(const uint8_t *at, size_t n) {
    wchar_t *path = wide(at, n);
    FILE *f = path ? _wfreopen(path, L"w", stderr) : NULL;
    if (f) { setvbuf(stderr, NULL, _IONBF, 0); SetStdHandle(STD_ERROR_HANDLE, (HANDLE)_get_osfhandle(_fileno(stderr))); }
    free(path);
    return f != NULL;
}

int32_t nako_windows_alert(const uint8_t *text, size_t n) {
    wchar_t *said = wide(text, n);
    if (!said) return 0;
    fprintf(stderr, "%.*s\n", (int)n, (const char *)text);
    int ok = MessageBoxW(NULL, said, L"Nako", MB_OK | MB_ICONERROR | MB_SETFOREGROUND) != 0;
    free(said);
    return ok;
}

int32_t nako_windows_open_link(const uint8_t *url, size_t n) {
    if (!((n > 8 && memcmp(url, "https://", 8) == 0) || (n > 7 && memcmp(url, "http://", 7) == 0))) return 0;
    wchar_t *at = wide(url, n);
    if (!at) return 0;
    HRESULT com = CoInitializeEx(NULL, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
    int ok = (INT_PTR)ShellExecuteW(NULL, L"open", at, NULL, NULL, SW_SHOWNORMAL) > 32;
    if (SUCCEEDED(com)) CoUninitialize();
    free(at);
    return ok;
}

int64_t nako_windows_pick(int32_t pictures, uint8_t *into, size_t cap) {
    enum { ROOM = 65536 };
    wchar_t *got = calloc(ROOM, sizeof *got), *whole = calloc(ROOM, sizeof *whole);
    int64_t n = -1;
    OPENFILENAMEW ask = { .lStructSize = sizeof ask, .hwndOwner = GetForegroundWindow(), .lpstrFile = got, .nMaxFile = ROOM,
        .lpstrFilter = pictures ? L"Images\0*.png;*.jpg;*.jpeg;*.gif;*.webp\0" : NULL,
        .Flags = OFN_EXPLORER | OFN_FILEMUSTEXIST | OFN_NOCHANGEDIR | OFN_HIDEREADONLY | (pictures ? 0 : OFN_ALLOWMULTISELECT) };
    DWORD pid = 0;
    if (ask.hwndOwner) GetWindowThreadProcessId(ask.hwndOwner, &pid);
    if (pid != GetCurrentProcessId()) ask.hwndOwner = NULL;
    HRESULT com = CoInitializeEx(NULL, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
    if (got && whole && !GetOpenFileNameW(&ask)) n = CommDlgExtendedError() == 0 ? 0 : -1;
    else if (got && whole) {
        // One file comes as its path. More come as their folder and then each name.
        const wchar_t *name = got + wcslen(got) + 1;
        n = 0;
        do {
            if (!*name) wcscpy_s(whole, ROOM, got);
            else if (swprintf(whole, ROOM, L"%s%s%s", got, got[wcslen(got) - 1] == L'\\' ? L"" : L"\\", name) < 0) break;
            int64_t k = narrow(whole, into + n, cap - (size_t)n);
            if (k > 0) { n += k; into[n++] = '\n'; }
            if (!*name) break;
            name += wcslen(name) + 1;
        } while (*name);
    }
    if (SUCCEEDED(com)) CoUninitialize();
    free(got); free(whole);
    return n;
}

// What the last look at the clipboard found, until it is copied out. Each window pastes on a thread of its own.
static _Thread_local uint8_t *held; static _Thread_local size_t held_n;

static int hold(const void *p, size_t n) {
    free(held);
    held = n ? malloc(n) : NULL;
    held_n = held ? n : 0;
    if (held && p) memcpy(held, p, n);
    return held != NULL;
}

static int hold_files(HDROP drop) {
    UINT count = DragQueryFileW(drop, 0xFFFFFFFF, NULL, 0);
    size_t cap = 1, n = 0;
    for (UINT i = 0; i < count; i++) cap += (size_t)DragQueryFileW(drop, i, NULL, 0) * 3 + 2;
    uint8_t *list = malloc(cap);
    for (UINT i = 0; list && i < count; i++) {
        UINT k = DragQueryFileW(drop, i, NULL, 0) + 1;
        wchar_t *path = calloc(k, sizeof *path);
        int64_t got = path && DragQueryFileW(drop, i, path, k) ? narrow(path, list + n, cap - n) : 0;
        if (got > 0) { n += (size_t)got; list[n++] = '\n'; }
        free(path);
    }
    int ok = list && n && hold(list, n);
    free(list);
    return ok;
}

// Lets Windows draw the picture, so every layout and depth comes out as RGBA. What it leaves in the last byte means nothing.
static int hold_picture(HBITMAP picture, int32_t *size) {
    enum { MOST = 1 << 26 };
    BITMAP about; int ok = 0;
    if (!GetObjectW(picture, sizeof about, &about) || about.bmWidth <= 0 || about.bmHeight <= 0 || (int64_t)about.bmWidth * about.bmHeight > MOST) return 0;
    size_t n = (size_t)about.bmWidth * (size_t)about.bmHeight * 4;
    BITMAPINFO want = { .bmiHeader = { sizeof(BITMAPINFOHEADER), about.bmWidth, -about.bmHeight, 1, 32, BI_RGB, 0, 0, 0, 0, 0 } };
    HDC dc = GetDC(NULL);
    if (dc && hold(NULL, n)) ok = GetDIBits(dc, picture, 0, (UINT)about.bmHeight, held, &want, DIB_RGB_COLORS) == about.bmHeight;
    if (dc) ReleaseDC(NULL, dc);
    for (size_t i = 0; ok && i < n; i += 4) { uint8_t b = held[i]; held[i] = held[i + 2]; held[i + 2] = b; held[i + 3] = 255; }
    size[0] = about.bmWidth; size[1] = about.bmHeight;
    return ok;
}

// 1 when files were copied, 2 for a PNG, 3 for a picture as RGBA of `size`, 0 for neither, and -1 when the clipboard can't be opened.
int32_t nako_windows_look_at_clipboard(int32_t *size, size_t size_n) {
    int32_t kind = 0, open = 0;
    if (size_n < 2) return -1;
    // Another program may be holding it for a moment.
    for (int i = 0; i < 20 && !(open = OpenClipboard(NULL)); i++) Sleep(25);
    if (!open) return -1;
    HANDLE h; UINT png = RegisterClipboardFormatW(L"PNG");
    if ((h = GetClipboardData(CF_HDROP)) && hold_files((HDROP)h)) kind = 1;
    // Browsers and some editors offer a PNG too, which keeps what is see-through.
    if (!kind && png && (h = GetClipboardData(png))) {
        const uint8_t *p = GlobalLock(h);
        size_t n = GlobalSize(h);
        if (p && n > 8 && memcmp(p, "\x89PNG\r\n\x1a\n", 8) == 0 && hold(p, n)) kind = 2;
        if (p) GlobalUnlock(h);
    }
    // Windows makes this one from any other form of picture.
    if (!kind && (h = GetClipboardData(CF_BITMAP)) && hold_picture((HBITMAP)h, size)) kind = 3;
    CloseClipboard();
    return kind;
}

int64_t nako_windows_clipboard_size(void) { return (int64_t)held_n; }

// Copies out what the last look found, and lets it go.
int32_t nako_windows_take_clipboard(uint8_t *into, size_t cap) {
    int ok = held && cap == held_n;
    if (ok) memcpy(into, held, held_n);
    free(held);
    held = NULL; held_n = 0;
    return ok;
}

int32_t nako_windows_show_file(const uint8_t *path, size_t n) {
    wchar_t *at = wide(path, n);
    if (!at) return 0;
    HRESULT com = CoInitializeEx(NULL, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
    PIDLIST_ABSOLUTE item = ILCreateFromPathW(at);
    int ok = item && SUCCEEDED(SHOpenFolderAndSelectItems(item, 0, NULL, 0));
    ILFree(item);
    if (SUCCEEDED(com)) CoUninitialize();
    free(at);
    return ok;
}

int64_t nako_windows_downloads(uint8_t *into, size_t cap) {
    // FOLDERID_Downloads, written out so no library of ids is needed.
    static const GUID downloads = { 0x374de290, 0x123f, 0x4565, { 0x91, 0x64, 0x39, 0xc4, 0x92, 0x5e, 0x46, 0x7b } };
    wchar_t *path = NULL;
    int64_t n = SUCCEEDED(SHGetKnownFolderPath(&downloads, 0, NULL, &path)) ? narrow(path, into, cap) : 0;
    CoTaskMemFree(path);
    return n;
}

// The microphone, as 16-bit mono sound. Only one thread records. Sound waits in these pieces for up to two seconds.
enum { PIECES = 64, PIECE = 1024 };
static HWAVEIN mic; static HANDLE mic_ready; static WAVEHDR pieces[PIECES]; static uint8_t sound[PIECES][PIECE]; static int next_piece; static ULONGLONG last_sound;

void nako_windows_mic_close(void) {
    if (mic) {
        waveInReset(mic);
        for (int i = 0; i < PIECES; i++) if (pieces[i].dwFlags & WHDR_PREPARED) waveInUnprepareHeader(mic, &pieces[i], sizeof pieces[i]);
        waveInClose(mic);
    }
    if (mic_ready) CloseHandle(mic_ready);
    mic = NULL; mic_ready = NULL;
}

// Windows changes the microphone's own format to this one. Returns 1 once it is recording.
int32_t nako_windows_mic_open(int32_t rate) {
    WAVEFORMATEX as = { WAVE_FORMAT_PCM, 1, (DWORD)rate, (DWORD)rate * 2, 2, 16, 0 };
    nako_windows_mic_close();
    memset(pieces, 0, sizeof pieces);
    next_piece = 0;
    if (!(mic_ready = CreateEventW(NULL, FALSE, FALSE, NULL))) return 0;
    int ok = waveInOpen(&mic, WAVE_MAPPER, &as, (DWORD_PTR)mic_ready, 0, CALLBACK_EVENT) == MMSYSERR_NOERROR;
    if (!ok) mic = NULL;
    for (int i = 0; ok && i < PIECES; i++) {
        pieces[i].lpData = (LPSTR)sound[i];
        pieces[i].dwBufferLength = PIECE;
        ok = waveInPrepareHeader(mic, &pieces[i], sizeof pieces[i]) == MMSYSERR_NOERROR && waveInAddBuffer(mic, &pieces[i], sizeof pieces[i]) == MMSYSERR_NOERROR;
    }
    ok = ok && waveInStart(mic) == MMSYSERR_NOERROR;
    last_sound = GetTickCount64();
    if (!ok) nako_windows_mic_close();
    return ok;
}

// Waits up to `ms` for sound. Returns how many bytes it filled in, 0 when none came, or -1 when the microphone is gone.
int64_t nako_windows_mic_read(int32_t ms, uint8_t *into, size_t cap) {
    size_t n = 0;
    if (!mic) return -1;
    if (!(pieces[next_piece].dwFlags & WHDR_DONE)) WaitForSingleObject(mic_ready, (DWORD)ms);
    while (pieces[next_piece].dwFlags & WHDR_DONE) {
        WAVEHDR *p = &pieces[next_piece];
        if (n + p->dwBytesRecorded > cap) break;
        memcpy(into + n, p->lpData, p->dwBytesRecorded);
        n += p->dwBytesRecorded;
        p->dwFlags &= ~(DWORD)WHDR_DONE;
        p->dwBytesRecorded = 0;
        if (waveInAddBuffer(mic, p, sizeof *p) != MMSYSERR_NOERROR) return -1;
        next_piece = (next_piece + 1) % PIECES;
    }
    // An unplugged microphone just goes quiet. One that works sends sound even in silence.
    if (n) last_sound = GetTickCount64();
    else if (GetTickCount64() - last_sound > 3000) return -1;
    return (int64_t)n;
}

int64_t nako_windows_program(uint8_t *into, size_t cap) {
    wchar_t path[2048];
    DWORD n = GetModuleFileNameW(NULL, path, 2048);
    return n > 0 && n < 2048 ? narrow(path, into, cap) : 0;
}

// Copies out a file built into the program, or with no room only says its size. 0 when there is none.
int64_t nako_windows_built_in(const uint8_t *name, size_t n, uint8_t *into, size_t cap) {
    wchar_t *called = wide(name, n);
    HRSRC at = called ? FindResourceW(NULL, called, (LPCWSTR)RT_RCDATA) : NULL;
    free(called);
    DWORD size = at ? SizeofResource(NULL, at) : 0;
    const void *bytes = size ? LockResource(LoadResource(NULL, at)) : NULL;
    if (!bytes) return 0;
    if (cap >= size) memcpy(into, bytes, size);
    return size;
}

// Where the running program goes while a new one takes its place. Windows won't delete it before it ends.
static int old_name(wchar_t *path, wchar_t *old) {
    DWORD n = GetModuleFileNameW(NULL, path, 2048);
    return n > 0 && n < 2040 && swprintf(old, 2048, L"%ls.old", path) > 0;
}

// Puts a copy of `from` where this program is. When that fails, this program stays.
int32_t nako_windows_swap(const uint8_t *from, size_t n) {
    wchar_t path[2048], old[2048], *new = wide(from, n);
    int ok = 0;
    if (new && old_name(path, old)) {
        SetFileAttributesW(old, FILE_ATTRIBUTE_NORMAL);
        if (MoveFileExW(path, old, MOVEFILE_REPLACE_EXISTING)) {
            ok = CopyFileW(new, path, FALSE);
            if (ok) SetFileAttributesW(old, FILE_ATTRIBUTE_HIDDEN);
            else MoveFileExW(old, path, MOVEFILE_REPLACE_EXISTING);
        }
    }
    free(new);
    return ok;
}

// Removes what the last swap left. 1 once nothing is left.
int32_t nako_windows_tidy(void) {
    wchar_t path[2048], old[2048];
    if (!old_name(path, old)) return 1;
    SetFileAttributesW(old, FILE_ATTRIBUTE_NORMAL);
    return DeleteFileW(old) || GetLastError() == ERROR_FILE_NOT_FOUND;
}

// Starts the program now at this one's path.
int32_t nako_windows_start_again(void) {
    wchar_t path[2048], line[2056];
    DWORD n = GetModuleFileNameW(NULL, path, 2048);
    if (n == 0 || n >= 2048 || swprintf(line, 2056, L"\"%ls\"", path) < 0) return 0;
    STARTUPINFOW how = { .cb = sizeof how }; PROCESS_INFORMATION made;
    if (!CreateProcessW(path, line, NULL, NULL, FALSE, 0, NULL, NULL, &how, &made)) return 0;
    CloseHandle(made.hThread); CloseHandle(made.hProcess);
    return 1;
}

int32_t nako_windows_light(void) {
    DWORD on = 1, size = sizeof on;
    LSTATUS r = RegGetValueW(HKEY_CURRENT_USER, L"Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize", L"AppsUseLightTheme", RRF_RT_REG_DWORD, NULL, &on, &size);
    return r != ERROR_SUCCESS || on != 0;
}

// The speaker, for 48 kHz 16-bit mono sound. Lines queue behind each other. A line from before the last hush isn't played.
typedef struct line { WAVEHDR head; struct line *next; DWORD from; } line;
static SRWLOCK speaking = SRWLOCK_INIT; static HWAVEOUT speaker; static line *lines; static int64_t quiet_until;
static DWORD queued; // Samples given to the speaker since it last started at 0.

static void drop_played(void) {
    while (lines && (lines->head.dwFlags & WHDR_DONE)) {
        line *l = lines;
        lines = l->next;
        waveOutUnprepareHeader(speaker, &l->head, sizeof l->head);
        free(l);
    }
}

int32_t nako_windows_say(int64_t round, const uint8_t *pcm, size_t n) {
    static const WAVEFORMATEX as = { WAVE_FORMAT_PCM, 1, 48000, 96000, 2, 16, 0 };
    int ok = 0;
    line *l = n && n < (1u << 28) ? calloc(1, sizeof *l + n) : NULL;
    if (!l) return 0;
    memcpy(l + 1, pcm, n);
    l->head.lpData = (LPSTR)(l + 1);
    l->head.dwBufferLength = (DWORD)n;
    AcquireSRWLockExclusive(&speaking);
    drop_played();
    if (round >= quiet_until) {
        // Opened anew after a pause, so it follows the speaker Windows uses now.
        if (!lines && speaker) { waveOutClose(speaker); speaker = NULL; }
        if (!speaker) queued = 0;
        if (speaker || waveOutOpen(&speaker, WAVE_MAPPER, &as, 0, 0, CALLBACK_NULL) == MMSYSERR_NOERROR) {
            ok = waveOutPrepareHeader(speaker, &l->head, sizeof l->head) == MMSYSERR_NOERROR;
            if (ok && waveOutWrite(speaker, &l->head, sizeof l->head) != MMSYSERR_NOERROR) { waveOutUnprepareHeader(speaker, &l->head, sizeof l->head); ok = 0; }
        } else speaker = NULL;
    }
    if (ok) { l->from = queued; queued += (DWORD)(n / 2); line **end = &lines; while (*end) end = &(*end)->next; *end = l; }
    ReleaseSRWLockExclusive(&speaking);
    if (!ok) free(l);
    return ok;
}

void nako_windows_hush(int64_t round) {
    AcquireSRWLockExclusive(&speaking);
    quiet_until = round;
    if (speaker) { waveOutReset(speaker); drop_played(); queued = 0; }
    ReleaseSRWLockExclusive(&speaking);
}

// How loud the sound coming out now is, from 0 to 32768, or -1 when nothing plays.
int32_t nako_windows_voice(void) {
    int32_t loud = -1;
    AcquireSRWLockExclusive(&speaking);
    drop_played();
    if (lines) {
        MMTIME t = { .wType = TIME_SAMPLES };
        loud = 0;
        if (waveOutGetPosition(speaker, &t, sizeof t) == MMSYSERR_NOERROR && (t.wType == TIME_SAMPLES || t.wType == TIME_BYTES)) {
            DWORD at = t.wType == TIME_BYTES ? t.u.cb / 2 : t.u.sample;
            for (line *l = lines; l; l = l->next) {
                DWORD n = l->head.dwBufferLength / 2;
                if (at < l->from || at - l->from >= n) continue;
                const int16_t *pcm = (const int16_t *)(const void *)l->head.lpData + (at - l->from);
                DWORD left = n - (at - l->from), take = left < 1920 ? left : 1920;
                double sum = 0;
                for (DWORD i = 0; i < take; i++) sum += (double)pcm[i] * pcm[i];
                loud = (int32_t)sqrt(sum / take);
                break;
            }
        }
    }
    ReleaseSRWLockExclusive(&speaking);
    return loud;
}

// A module's `wake.dll`, which hears one phrase. Only the thread that records uses it.
static HMODULE ear; static int32_t (*ear_hear)(const int16_t *, int32_t); static void (*ear_close)(void);

void nako_windows_wake_close(void) {
    if (ear) { if (ear_close) ear_close(); FreeLibrary(ear); }
    ear = NULL; ear_hear = NULL; ear_close = NULL;
}

int32_t nako_windows_wake_open(const uint8_t *folder, size_t n) {
    wchar_t *at = wide(folder, n), file[2048];
    nako_windows_wake_close();
    // What it needs is looked for beside it first. Windows has an older onnxruntime.dll of its own.
    if (at && swprintf(file, 2048, L"%ls\\wake.dll", at) > 0) ear = LoadLibraryExW(file, NULL, LOAD_WITH_ALTERED_SEARCH_PATH);
    int32_t (*start)(const char *) = ear ? (int32_t (*)(const char *))(void *)GetProcAddress(ear, "wake_open") : NULL;
    if (ear) { ear_hear = (int32_t (*)(const int16_t *, int32_t))(void *)GetProcAddress(ear, "wake_hear"); ear_close = (void (*)(void))(void *)GetProcAddress(ear, "wake_close"); }
    char *plain = calloc(n + 1, 1);
    if (plain) memcpy(plain, folder, n);
    int ok = start && ear_hear && ear_close && plain && start(plain) == 1;
    free(plain); free(at);
    if (!ok) nako_windows_wake_close();
    return ok;
}

int32_t nako_windows_wake_hear(const uint8_t *pcm, size_t n) { return ear_hear ? ear_hear((const int16_t *)(const void *)pcm, (int32_t)(n / 2)) : 0; }
