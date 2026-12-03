// Volumen de cada fuente de audio por separado (como el mezclador de macOS/Windows): cada
// pestaña del navegador, Spotify, un curso… tiene su propia barra, y lo que la persona elige
// se queda. Si una pestaña vuelve a sonar (pausa y reanuda, o la página recarga) recupera su
// volumen en lugar del que PipeWire recuerda para toda la app.
//
// Los navegadores Chromium (Brave, Chrome) abren un flujo por pestaña, todos llamados
// «Playback» y sin el título de la página. Lo que sí dicen por MPRIS es qué está sonando:
// cuando aparece un flujo nuevo, el título que su app anuncia en ese momento es el de esa
// pestaña.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import * as Signals from 'resource:///org/gnome/shell/misc/signals.js';
import * as Volume from 'resource:///org/gnome/shell/ui/status/volume.js';

const PAIR_DELAY_MS = 450;      // MPRIS cambia de título un instante después del flujo nuevo
const SAVE_DELAY_MS = 800;
const MAX_SAVED = 200;
// Nombres que los navegadores ponen a todos sus flujos: no dicen qué está sonando.
const GENERIC = /^(playback|audiostream|audio stream|output|simple dsp|alsa playback|.*callbackdriver.*)$/i;

function words(text) {
    return String(text ?? '').toLowerCase().replace(/\.instance[\w-]*$/, '').split(/[^a-z0-9]+/)
        .filter(w => w.length > 2 && !['org', 'com', 'mpris', 'mediaplayer2', 'instance', 'desktop', 'browser',
            'stable', 'media', 'player'].includes(w));
}

// Navegadores Chromium se anuncian como «chromium» en el bus aunque sean Brave, Chrome o Edge.
const ALIASES = {chromium: ['brave', 'chrome', 'chromium', 'edge', 'vivaldi', 'opera'], brave: ['chromium']};

function streamWords(stream) {
    return new Set([...words(stream.get_name()), ...words(stream.get_application_id()),
        ...words(stream.get_icon_name())]);
}

// ¿Este reproductor MPRIS es de la misma app que el flujo?
export function sameApp(player, stream) {
    const have = streamWords(stream);
    const wanted = [...words(player.busName?.replace(/^org\.mpris\.MediaPlayer2\./, '')), ...words(player.appName)];
    return wanted.some(w => have.has(w)) || wanted.flatMap(w => ALIASES[w] ?? []).some(w => have.has(w));
}

export class StreamVolumes extends Signals.EventEmitter {
    // players(): los reproductores MPRIS que suenan, el último primero.
    constructor(players = () => []) {
        super();
        this._players = players;
        this._control = Volume.getMixerControl();
        this._entries = new Map();      // id del flujo → {stream, title, key}
        this._timeouts = new Set();
        const folder = GLib.build_filenamev([GLib.get_user_config_dir(), 'macify']);
        GLib.mkdir_with_parents(folder, 0o700);
        this._file = Gio.File.new_for_path(GLib.build_filenamev([folder, 'volumes.json']));
        this._saved = this._load();
        this._control.connectObject(
            'stream-added', (_c, id) => this._added(id),
            'stream-removed', (_c, id) => this._removed(id),
            'state-changed', () => this._scan(), this);
        this._scan();
    }

    _load() {
        try {
            const [, bytes] = this._file.load_contents(null);
            const data = JSON.parse(new TextDecoder().decode(bytes));
            return new Map(Object.entries(data).filter(([, v]) => typeof v === 'number'));
        } catch {
            return new Map();
        }
    }

    _queueSave() {
        if (this._saveId)
            return;
        this._saveId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SAVE_DELAY_MS, () => {
            this._saveId = 0;
            const data = JSON.stringify(Object.fromEntries(this._saved), null, 1);
            try {
                this._file.replace_contents(new TextEncoder().encode(data), null, false,
                    Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION, null);
            } catch (e) {
                console.warn(`Macify: volumes: ${e.message}`);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _later(ms, callback) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._timeouts.delete(id);
            callback();
            return GLib.SOURCE_REMOVE;
        });
        this._timeouts.add(id);
    }

    _scan() {
        for (const stream of this._control.get_sink_inputs?.() ?? []) {
            if (!stream.is_event_stream && !this._entries.has(stream.id))
                this._track(stream, false);
        }
    }

    _added(id) {
        const stream = this._control.lookup_stream_id(id);
        if (!stream || stream.is_event_stream || !this._control.get_sink_inputs().includes(stream))
            return;
        this._track(stream, true);
    }

    _track(stream, isNew) {
        const entry = {stream, title: this._ownTitle(stream), key: null};
        this._entries.set(stream.id, entry);
        stream.connectObject('notify::volume', () => this.emit('level-changed', stream.id),
            'notify::is-muted', () => this.emit('level-changed', stream.id), this);
        this._label(entry);
        this.emit('changed');
        if (!isNew)
            return;
        // Otra pestaña de la misma app sonando: ésta empieza con su propio volumen, no con el
        // último que PipeWire recuerda para toda la app (que puede ser el de la otra pestaña).
        const siblings = this._siblings(entry).length > 0;
        this._later(PAIR_DELAY_MS, () => {
            if (!this._entries.has(stream.id))
                return;
            this._label(entry);
            const app = `${stream.get_name() ?? ''}\n`;
            const saved = this._saved.get(entry.key) ?? (siblings ? undefined : this._saved.get(app));
            if (saved !== undefined)
                this._apply(stream, saved);
            else if (siblings)
                this._apply(stream, 1);
            this.emit('changed');
        });
    }

    _removed(id) {
        const entry = this._entries.get(id);
        if (!entry)
            return;
        entry.stream.disconnectObject(this);
        this._entries.delete(id);
        this.emit('changed');
    }

    _siblings(entry) {
        const app = entry.stream.get_name();
        return [...this._entries.values()].filter(e => e !== entry && e.stream.get_name() === app);
    }

    // El nombre del flujo, si dice algo (Firefox y otras apps ponen el de la página o la canción).
    _ownTitle(stream) {
        const description = stream.get_description?.() ?? '';
        return description && !GENERIC.test(description.trim()) && description !== stream.get_name()
            ? description : '';
    }

    // Qué está sonando en este flujo: su propio nombre o el título que su app anuncia por MPRIS.
    _label(entry) {
        const own = this._ownTitle(entry.stream);
        if (own) {
            entry.title = own;
        } else {
            const player = this._players().find(p => sameApp(p, entry.stream));
            // Con varias pestañas de la misma app, el título de MPRIS sólo es fiable al aparecer
            // el flujo (es el de la pestaña que empezó a sonar); después sigue a la más reciente.
            if (player?.title && (!entry.title || this._siblings(entry).length === 0))
                entry.title = player.title;
        }
        entry.key = `${entry.stream.get_name() ?? ''}\n${entry.title ?? ''}`;
    }

    // La app (o su pestaña) pasó a otra canción: si es la única de su app, sigue su título y
    // se lleva el volumen elegido (la reproducción automática no lo debe perder).
    refreshTitles() {
        let changed = false;
        for (const entry of this._entries.values()) {
            const before = entry.key;
            this._label(entry);
            if (entry.key !== before) {
                changed = true;
                if (this._saved.has(before) && !this._saved.has(entry.key))
                    this._remember(entry.key, this._saved.get(before));
            }
        }
        if (changed)
            this.emit('changed');
    }

    _apply(stream, level) {
        stream.volume = Math.round(Math.max(0, Math.min(1, level)) * this._control.get_vol_max_norm());
        if (stream.is_muted && level > 0)
            stream.change_is_muted(false);
        stream.push_volume();
    }

    _remember(key, level) {
        this._saved.delete(key);
        this._saved.set(key, level);
        while (this._saved.size > MAX_SAVED)
            this._saved.delete(this._saved.keys().next().value);
        this._queueSave();
    }

    // Las fuentes que suenan ahora: {id, app, title, icon}.
    get streams() {
        return [...this._entries.values()].map(({stream, title}) => ({
            id: stream.id,
            app: stream.get_name() || '',
            title: title || '',
            icon: stream.get_icon_name() || '',
            appId: stream.get_application_id() || '',
        }));
    }

    level(id) {
        const stream = this._entries.get(id)?.stream;
        if (!stream)
            return 0;
        return stream.is_muted ? 0 : stream.volume / this._control.get_vol_max_norm();
    }

    // Lo que elige la persona: se aplica sólo a este flujo y se recuerda para cuando vuelva.
    setLevel(id, value) {
        const entry = this._entries.get(id);
        if (!entry)
            return;
        const level = Math.max(0, Math.min(1, value));
        this._apply(entry.stream, level);
        this._remember(entry.key, level);
        // La app sola (sin título) también: Spotify recupera su volumen aunque cambie de canción.
        if (!this._siblings(entry).length)
            this._remember(`${entry.stream.get_name() ?? ''}\n`, level);
    }

    destroy() {
        this._control.disconnectObject(this);
        for (const {stream} of this._entries.values())
            stream.disconnectObject(this);
        this._entries.clear();
        this._timeouts.forEach(id => GLib.source_remove(id));
        this._timeouts.clear();
        if (this._saveId) {
            GLib.source_remove(this._saveId);
            this._saveId = 0;
        }
    }
}
