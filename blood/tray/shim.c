// A StatusNotifierItem with a com.canonical.dbusmenu menu, over the system's libdbus.
#include <dlfcn.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

typedef struct Conn Conn;
typedef struct Msg Msg;
typedef struct { _Alignas(16) char room[128]; } Iter;  // DBusMessageIter is 72 bytes.
typedef uint32_t Bool;

#define FUNCS(X) \
    X(Conn *, dbus_bus_get_private, (int, void *)) \
    X(void, dbus_connection_set_exit_on_disconnect, (Conn *, Bool)) \
    X(const char *, dbus_bus_get_unique_name, (Conn *)) \
    X(void, dbus_bus_add_match, (Conn *, const char *, void *)) \
    X(Bool, dbus_connection_read_write, (Conn *, int)) \
    X(Msg *, dbus_connection_pop_message, (Conn *)) \
    X(Bool, dbus_connection_send, (Conn *, Msg *, uint32_t *)) \
    X(void, dbus_connection_flush, (Conn *)) \
    X(void, dbus_connection_close, (Conn *)) \
    X(void, dbus_connection_unref, (Conn *)) \
    X(Msg *, dbus_message_new_method_call, (const char *, const char *, const char *, const char *)) \
    X(Msg *, dbus_message_new_method_return, (Msg *)) \
    X(Msg *, dbus_message_new_error, (Msg *, const char *, const char *)) \
    X(void, dbus_message_unref, (Msg *)) \
    X(int, dbus_message_get_type, (Msg *)) \
    X(Bool, dbus_message_get_no_reply, (Msg *)) \
    X(void, dbus_message_set_no_reply, (Msg *, Bool)) \
    X(Bool, dbus_message_is_method_call, (Msg *, const char *, const char *)) \
    X(Bool, dbus_message_is_signal, (Msg *, const char *, const char *)) \
    X(const char *, dbus_message_get_path, (Msg *)) \
    X(Bool, dbus_message_iter_init, (Msg *, Iter *)) \
    X(void, dbus_message_iter_init_append, (Msg *, Iter *)) \
    X(int, dbus_message_iter_get_arg_type, (Iter *)) \
    X(void, dbus_message_iter_get_basic, (Iter *, void *)) \
    X(Bool, dbus_message_iter_next, (Iter *)) \
    X(void, dbus_message_iter_recurse, (Iter *, Iter *)) \
    X(Bool, dbus_message_iter_append_basic, (Iter *, int, const void *)) \
    X(Bool, dbus_message_iter_append_fixed_array, (Iter *, int, const void *, int)) \
    X(Bool, dbus_message_iter_open_container, (Iter *, int, const char *, Iter *)) \
    X(Bool, dbus_message_iter_close_container, (Iter *, Iter *))
#define DECLARE(ret, name, args) static ret (*p_##name) args;
FUNCS(DECLARE)

static const char ITEM[] = "org.kde.StatusNotifierItem", MENU[] = "com.canonical.dbusmenu", PROPS[] = "org.freedesktop.DBus.Properties";
static const char WATCHER[] = "org.kde.StatusNotifierWatcher", ITEM_AT[] = "/StatusNotifierItem", MENU_AT[] = "/MenuBar";
static const char *const LABELS[] = { "Show Nako", "New Chat", NULL, "Sign Out", "Quit Nako" };
static const int PRESS[] = { 2, 3, 0, 4, 5 };
enum { ROWS = 5 };

static Conn *bus;
static uint8_t *icon;
static int icon_side;
static char token[512];

static bool load(void) {
    static int ready;
    if (ready) return ready > 0;
    ready = -1;
    void *lib = dlopen("libdbus-1.so.3", RTLD_NOW | RTLD_LOCAL);
    if (!lib) return false;
#define FIND(ret, name, args) { void *f = dlsym(lib, #name); if (!f) return false; memcpy(&p_##name, &f, sizeof f); }
    FUNCS(FIND)
    ready = 1;
    return true;
}

static void put_s(Iter *it, const char *s) { p_dbus_message_iter_append_basic(it, 's', &s); }
static void put_i(Iter *it, int type, int32_t n) { p_dbus_message_iter_append_basic(it, type, &n); }
static void var_s(Iter *it, int type, const char *s) {
    char sig[2] = { (char)type, 0 }; Iter v;
    p_dbus_message_iter_open_container(it, 'v', sig, &v); p_dbus_message_iter_append_basic(&v, type, &s); p_dbus_message_iter_close_container(it, &v);
}
static void var_i(Iter *it, int type, int32_t n) {
    char sig[2] = { (char)type, 0 }; Iter v;
    p_dbus_message_iter_open_container(it, 'v', sig, &v); put_i(&v, type, n); p_dbus_message_iter_close_container(it, &v);
}

static void put_icon(Iter *it, bool filled) {
    Iter all, one, bytes;
    p_dbus_message_iter_open_container(it, 'a', "(iiay)", &all);
    if (filled) {
        p_dbus_message_iter_open_container(&all, 'r', NULL, &one);
        put_i(&one, 'i', icon_side); put_i(&one, 'i', icon_side);
        p_dbus_message_iter_open_container(&one, 'a', "y", &bytes);
        p_dbus_message_iter_append_fixed_array(&bytes, 'y', &icon, icon_side * icon_side * 4);
        p_dbus_message_iter_close_container(&one, &bytes);
        p_dbus_message_iter_close_container(&all, &one);
    }
    p_dbus_message_iter_close_container(it, &all);
}

static const char *const ITEM_PROPS[] = { "Category", "Id", "Title", "Status", "WindowId", "IconName", "IconPixmap", "ToolTip", "ItemIsMenu", "Menu", NULL };
static const char *const MENU_PROPS[] = { "Version", "TextDirection", "Status", "IconThemePath", NULL };

// Appends one property as a variant. False when there is none by that name.
static bool put_prop(Iter *it, bool menu, const char *name) {
    Iter v, in;
#define IS(x) !strcmp(name, x)
    if (menu) {
        if (IS("Version")) var_i(it, 'u', 3);
        else if (IS("TextDirection")) var_s(it, 's', "ltr");
        else if (IS("Status")) var_s(it, 's', "normal");
        else if (IS("IconThemePath")) {
            p_dbus_message_iter_open_container(it, 'v', "as", &v); p_dbus_message_iter_open_container(&v, 'a', "s", &in);
            p_dbus_message_iter_close_container(&v, &in); p_dbus_message_iter_close_container(it, &v);
        } else return false;
        return true;
    }
    if (IS("Category")) var_s(it, 's', "ApplicationStatus");
    else if (IS("Id")) var_s(it, 's', "bot.nako.desktop.blood");
    else if (IS("Title")) var_s(it, 's', "Nako");
    else if (IS("Status")) var_s(it, 's', "Active");
    else if (IS("WindowId")) var_i(it, 'i', 0);
    else if (IS("IconName")) var_s(it, 's', "");
    else if (IS("ItemIsMenu")) var_i(it, 'b', 0);
    else if (IS("Menu")) var_s(it, 'o', MENU_AT);
    else if (IS("IconPixmap")) { p_dbus_message_iter_open_container(it, 'v', "a(iiay)", &v); put_icon(&v, true); p_dbus_message_iter_close_container(it, &v); }
    else if (IS("ToolTip")) {
        p_dbus_message_iter_open_container(it, 'v', "(sa(iiay)ss)", &v); p_dbus_message_iter_open_container(&v, 'r', NULL, &in);
        put_s(&in, ""); put_icon(&in, false); put_s(&in, "Nako"); put_s(&in, "");
        p_dbus_message_iter_close_container(&v, &in); p_dbus_message_iter_close_container(it, &v);
    } else return false;
    return true;
}

static void entry_s(Iter *dict, const char *key, const char *value) {
    Iter e; p_dbus_message_iter_open_container(dict, 'e', NULL, &e); put_s(&e, key); var_s(&e, 's', value); p_dbus_message_iter_close_container(dict, &e);
}

// The look of a menu row. Row 0 is the menu itself.
static void put_row_props(Iter *it, int id) {
    Iter dict;
    p_dbus_message_iter_open_container(it, 'a', "{sv}", &dict);
    if (id == 0) entry_s(&dict, "children-display", "submenu");
    else if (!LABELS[id - 1]) entry_s(&dict, "type", "separator");
    else entry_s(&dict, "label", LABELS[id - 1]);
    p_dbus_message_iter_close_container(it, &dict);
}

static void put_row(Iter *it, int id, bool deep) {
    Iter row, kids, v;
    p_dbus_message_iter_open_container(it, 'r', NULL, &row);
    put_i(&row, 'i', id);
    put_row_props(&row, id);
    p_dbus_message_iter_open_container(&row, 'a', "v", &kids);
    for (int i = 1; id == 0 && deep && i <= ROWS; i++) {
        p_dbus_message_iter_open_container(&kids, 'v', "(ia{sv}av)", &v); put_row(&v, i, false); p_dbus_message_iter_close_container(&kids, &v);
    }
    p_dbus_message_iter_close_container(&row, &kids);
    p_dbus_message_iter_close_container(it, &row);
}

static bool next_s(Iter *it, const char **s) {
    if (p_dbus_message_iter_get_arg_type(it) != 's') return false;
    p_dbus_message_iter_get_basic(it, s); p_dbus_message_iter_next(it);
    return true;
}
static bool next_i(Iter *it, int32_t *n) {
    if (p_dbus_message_iter_get_arg_type(it) != 'i') return false;
    p_dbus_message_iter_get_basic(it, n); p_dbus_message_iter_next(it);
    return true;
}
static int pressed(int32_t id, const char *what) { return id >= 1 && id <= ROWS && !strcmp(what, "clicked") ? PRESS[id - 1] : 0; }

static const char ITEM_XML[] = "<node><interface name=\"org.kde.StatusNotifierItem\">"
    "<property name=\"Category\" type=\"s\" access=\"read\"/><property name=\"Id\" type=\"s\" access=\"read\"/><property name=\"Title\" type=\"s\" access=\"read\"/><property name=\"Status\" type=\"s\" access=\"read\"/>"
    "<property name=\"WindowId\" type=\"i\" access=\"read\"/><property name=\"IconName\" type=\"s\" access=\"read\"/><property name=\"IconPixmap\" type=\"a(iiay)\" access=\"read\"/>"
    "<property name=\"ToolTip\" type=\"(sa(iiay)ss)\" access=\"read\"/><property name=\"ItemIsMenu\" type=\"b\" access=\"read\"/><property name=\"Menu\" type=\"o\" access=\"read\"/>"
    "<method name=\"Activate\"><arg type=\"i\" direction=\"in\"/><arg type=\"i\" direction=\"in\"/></method><method name=\"SecondaryActivate\"><arg type=\"i\" direction=\"in\"/><arg type=\"i\" direction=\"in\"/></method>"
    "<method name=\"ContextMenu\"><arg type=\"i\" direction=\"in\"/><arg type=\"i\" direction=\"in\"/></method><method name=\"Scroll\"><arg type=\"i\" direction=\"in\"/><arg type=\"s\" direction=\"in\"/></method>"
    "<method name=\"ProvideXdgActivationToken\"><arg type=\"s\" direction=\"in\"/></method></interface></node>";
static const char MENU_XML[] = "<node><interface name=\"com.canonical.dbusmenu\"><property name=\"Version\" type=\"u\" access=\"read\"/><property name=\"TextDirection\" type=\"s\" access=\"read\"/>"
    "<property name=\"Status\" type=\"s\" access=\"read\"/><property name=\"IconThemePath\" type=\"as\" access=\"read\"/>"
    "<method name=\"GetLayout\"><arg type=\"i\" direction=\"in\"/><arg type=\"i\" direction=\"in\"/><arg type=\"as\" direction=\"in\"/><arg type=\"u\" direction=\"out\"/><arg type=\"(ia{sv}av)\" direction=\"out\"/></method>"
    "<method name=\"GetGroupProperties\"><arg type=\"ai\" direction=\"in\"/><arg type=\"as\" direction=\"in\"/><arg type=\"a(ia{sv})\" direction=\"out\"/></method>"
    "<method name=\"Event\"><arg type=\"i\" direction=\"in\"/><arg type=\"s\" direction=\"in\"/><arg type=\"v\" direction=\"in\"/><arg type=\"u\" direction=\"in\"/></method>"
    "<method name=\"EventGroup\"><arg type=\"a(isvu)\" direction=\"in\"/><arg type=\"ai\" direction=\"out\"/></method>"
    "<method name=\"AboutToShow\"><arg type=\"i\" direction=\"in\"/><arg type=\"b\" direction=\"out\"/></method>"
    "<method name=\"AboutToShowGroup\"><arg type=\"ai\" direction=\"in\"/><arg type=\"ai\" direction=\"out\"/><arg type=\"ai\" direction=\"out\"/></method></interface></node>";

static void no_ids(Iter *it) { Iter a; p_dbus_message_iter_open_container(it, 'a', "i", &a); p_dbus_message_iter_close_container(it, &a); }

// Answers one call, and returns what was pressed.
static int answer(Msg *m) {
    const char *at = p_dbus_message_get_path(m);
    bool menu = at && !strcmp(at, MENU_AT), ours = menu || (at && !strcmp(at, ITEM_AT));
    int got = 0;
    int32_t id = 0;
    const char *a = "", *b = "";
    Msg *r = p_dbus_message_new_method_return(m);
    Iter in, out, sub, e;
    if (!r) return 0;
    bool any = p_dbus_message_iter_init(m, &in), known = ours;
    p_dbus_message_iter_init_append(r, &out);
#define CALL(face, name) p_dbus_message_is_method_call(m, face, name)
    if (!ours) {}
    else if (CALL("org.freedesktop.DBus.Introspectable", "Introspect")) put_s(&out, menu ? MENU_XML : ITEM_XML);
    else if (CALL(PROPS, "Get")) known = any && next_s(&in, &a) && next_s(&in, &b) && put_prop(&out, menu, b);
    else if (CALL(PROPS, "GetAll")) {
        p_dbus_message_iter_open_container(&out, 'a', "{sv}", &sub);
        for (const char *const *p = menu ? MENU_PROPS : ITEM_PROPS; *p; p++) {
            p_dbus_message_iter_open_container(&sub, 'e', NULL, &e); put_s(&e, *p); put_prop(&e, menu, *p); p_dbus_message_iter_close_container(&sub, &e);
        }
        p_dbus_message_iter_close_container(&out, &sub);
    } else if (!menu && CALL(ITEM, "Activate")) got = 1;
    else if (!menu && (CALL(ITEM, "SecondaryActivate") || CALL(ITEM, "ContextMenu") || CALL(ITEM, "Scroll"))) {}
    else if (!menu && CALL(ITEM, "ProvideXdgActivationToken")) {
        known = any && next_s(&in, &a);
        if (known && strlen(a) < sizeof token) strcpy(token, a);
    } else if (menu && CALL(MENU, "GetLayout")) {
        int32_t deep = -1;
        known = any && next_i(&in, &id) && next_i(&in, &deep) && id >= 0 && id <= ROWS;
        if (known) { put_i(&out, 'u', 1); put_row(&out, id, deep != 0); }
    } else if (menu && CALL(MENU, "GetGroupProperties")) {
        bool want[ROWS + 1] = { false }, some = false;
        if (any && p_dbus_message_iter_get_arg_type(&in) == 'a')
            for (p_dbus_message_iter_recurse(&in, &sub); next_i(&sub, &id);) { some = true; if (id >= 0 && id <= ROWS) want[id] = true; }
        p_dbus_message_iter_open_container(&out, 'a', "(ia{sv})", &sub);
        for (int i = 0; i <= ROWS; i++) {
            if (some && !want[i]) continue;
            p_dbus_message_iter_open_container(&sub, 'r', NULL, &e); put_i(&e, 'i', i); put_row_props(&e, i); p_dbus_message_iter_close_container(&sub, &e);
        }
        p_dbus_message_iter_close_container(&out, &sub);
    } else if (menu && CALL(MENU, "Event")) { if (any && next_i(&in, &id) && next_s(&in, &a)) got = pressed(id, a); }
    else if (menu && CALL(MENU, "EventGroup")) {
        if (any && p_dbus_message_iter_get_arg_type(&in) == 'a')
            for (p_dbus_message_iter_recurse(&in, &sub); p_dbus_message_iter_get_arg_type(&sub) == 'r'; p_dbus_message_iter_next(&sub)) {
                p_dbus_message_iter_recurse(&sub, &e);
                if (!got && next_i(&e, &id) && next_s(&e, &a)) got = pressed(id, a);
            }
        no_ids(&out);
    } else if (menu && CALL(MENU, "AboutToShow")) put_i(&out, 'b', 0);
    else if (menu && CALL(MENU, "AboutToShowGroup")) { no_ids(&out); no_ids(&out); }
    else known = false;
    if (!known) { p_dbus_message_unref(r); r = p_dbus_message_new_error(m, "org.freedesktop.DBus.Error.UnknownMethod", "Not here"); }
    if (r) { if (!p_dbus_message_get_no_reply(m)) p_dbus_connection_send(bus, r, NULL); p_dbus_message_unref(r); }
    return got;
}

static void join(void) {
    Msg *m = p_dbus_message_new_method_call(WATCHER, "/StatusNotifierWatcher", WATCHER, "RegisterStatusNotifierItem");
    Iter it;
    if (!m) return;
    p_dbus_message_iter_init_append(m, &it);
    put_s(&it, p_dbus_bus_get_unique_name(bus));
    p_dbus_message_set_no_reply(m, 1);
    p_dbus_connection_send(bus, m, NULL);
    p_dbus_message_unref(m);
}

int nako_tray_close(void) {
    if (bus) { p_dbus_connection_close(bus); p_dbus_connection_unref(bus); }
    bus = NULL;
    free(icon);
    icon = NULL;
    return 0;
}

int nako_tray_open(const uint8_t *argb, size_t n, int side) {
    nako_tray_close();
    if (side < 1 || side > 256 || n != (size_t)side * (size_t)side * 4 || !load()) return 0;
    if (!(icon = malloc(n))) return 0;
    memcpy(icon, argb, n);
    icon_side = side;
    bus = p_dbus_bus_get_private(0, NULL);
    if (!bus) { nako_tray_close(); return 0; }
    p_dbus_connection_set_exit_on_disconnect(bus, 0);
    // A panel that starts later, or again, is told about the icon too.
    p_dbus_bus_add_match(bus, "type='signal',sender='org.freedesktop.DBus',interface='org.freedesktop.DBus',member='NameOwnerChanged',arg0='org.kde.StatusNotifierWatcher'", NULL);
    join();
    p_dbus_connection_flush(bus);
    return 1;
}

int nako_tray_wait(int ms, uint8_t *out, size_t n) {
    if (!bus || n == 0) return -1;
    out[0] = 0;
    if (!p_dbus_connection_read_write(bus, ms)) return -1;
    int got = 0;
    Msg *m;
    while (!got && (m = p_dbus_connection_pop_message(bus))) {
        if (p_dbus_message_get_type(m) == 1) got = answer(m);
        else if (p_dbus_message_is_signal(m, "org.freedesktop.DBus", "NameOwnerChanged")) {
            Iter in; const char *name, *old, *owner;
            if (p_dbus_message_iter_init(m, &in) && next_s(&in, &name) && next_s(&in, &old) && next_s(&in, &owner) && owner[0]) join();
        }
        p_dbus_message_unref(m);
    }
    p_dbus_connection_flush(bus);
    if (got) { if (strlen(token) < n) strcpy((char *)out, token); token[0] = 0; }
    return got;
}
