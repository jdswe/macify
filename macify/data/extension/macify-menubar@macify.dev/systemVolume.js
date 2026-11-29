// Volumen del sistema (la salida de audio por defecto), con el mismo control que usa GNOME.
// Si la persona activó «Sobreamplificación» en Ajustes › Sonido, llega hasta el máximo
// amplificado (150 %), como el control de GNOME; si no, hasta el 100 %.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gvc from 'gi://Gvc';

import * as Signals from 'resource:///org/gnome/shell/misc/signals.js';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Volume from 'resource:///org/gnome/shell/ui/status/volume.js';

const AMPLIFIED_KEY = 'allow-volume-above-100-percent';
const ICONS = ['audio-volume-muted-symbolic', 'audio-volume-low-symbolic',
    'audio-volume-medium-symbolic', 'audio-volume-high-symbolic'];

export class SystemVolume {
    constructor() {
        this._control = Volume.getMixerControl();
        this._settings = new Gio.Settings({schema_id: 'org.gnome.desktop.sound'});
    }

    get _sink() {
        return this._control?.get_default_sink() ?? null;
    }

    get available() {
        return Boolean(this._sink);
    }

    get amplified() {
        return this._settings.get_boolean(AMPLIFIED_KEY);
    }

    // 1 es el 100 %; con sobreamplificación, el máximo es mayor que 1.
    get maxLevel() {
        const norm = this._control.get_vol_max_norm();
        return (this.amplified ? this._control.get_vol_max_amplified() : norm) / norm;
    }

    get level() {
        const sink = this._sink;
        if (!sink)
            return 0;
        return sink.is_muted ? 0 : sink.volume / this._control.get_vol_max_norm();
    }

    set level(value) {
        const sink = this._sink;
        if (!sink)
            return;
        const level = Math.max(0, Math.min(this.maxLevel, value));
        sink.volume = Math.round(level * this._control.get_vol_max_norm());
        if (sink.is_muted && level > 0)
            sink.change_is_muted(false);
        sink.push_volume();
    }

    get icon() {
        const level = this.level;
        return ICONS[level <= 0 ? 0 : Math.min(3, Math.ceil(level * 3))];
    }

    // Cambia el volumen y lo muestra en pantalla como las teclas de volumen.
    nudge(delta) {
        this.level += delta;
        Main.osdWindowManager.showAll(new Gio.ThemedIcon({name: this.icon}), null, this.level, this.maxLevel);
    }

    // La sobreamplificación puede cambiar mientras tanto en Ajustes.
    onAmplifiedChanged(callback, owner) {
        this._settings.connectObject(`changed::${AMPLIFIED_KEY}`, callback, owner);
    }

    watch(callback, owner) {
        let sink;
        const watchSink = () => {
            sink?.disconnectObject(owner);
            sink = this._sink;
            sink?.connectObject('notify::volume', callback, 'notify::is-muted', callback, owner);
            callback();
        };
        this._control.connectObject('default-sink-changed', watchSink, owner);
        this.onAmplifiedChanged(callback, owner);
        watchSink();
        return () => {
            sink?.disconnectObject(owner);
            this._control.disconnectObject(owner);
            this.disconnect(owner);
        };
    }

    disconnect(owner) {
        this._settings.disconnectObject(owner);
    }
}

// PipeWire/PulseAudio identifica a la app que produce cada flujo. Dos pestañas del
// mismo navegador pueden compartir volumen aunque publiquen sesiones MPRIS distintas.
const APP_VOLUMES = 'macify-app-volumes';

function streamKey(stream) {
    const id = stream.get_application_id();
    if (id)
        return `id:${id.toLowerCase()}`;
    const name = stream.get_name();
    return name ? `name:${name.toLowerCase()}` : null;
}

export class AppVolume extends Signals.EventEmitter {
    constructor() {
        super();
        this._control = Volume.getMixerControl();
        this._streams = new Map();
        const saved = global.get_persistent_state(APP_VOLUMES, new GLib.VariantType('a{sd}'));
        this._saved = new Map(Object.entries(saved?.deepUnpack() ?? {}));
        this._control.connectObject('stream-added', () => this._queueRefresh(),
            'stream-removed', () => this._queueRefresh(), this);
        this._refresh();
    }

    _queueRefresh() {
        this._refreshId ??= GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._refreshId = null;
            this._refresh();
            return GLib.SOURCE_REMOVE;
        });
    }

    _refresh() {
        const inputs = new Set(this._control.get_sink_inputs().filter(stream => !stream.is_event_stream));
        for (const stream of this._streams.keys()) {
            if (!inputs.has(stream)) {
                stream.disconnectObject(this);
                this._streams.delete(stream);
            }
        }
        for (const stream of inputs) {
            const key = streamKey(stream);
            if (!this._streams.has(stream)) {
                stream.connectObject(
                    'notify::name', () => this._queueRefresh(),
                    'notify::application-id', () => this._queueRefresh(),
                    'notify::state', () => this._queueRefresh(),
                    'notify::volume', () => this.emit('levels-changed'),
                    'notify::is-muted', () => this.emit('levels-changed'), this);
            }
            if (key !== this._streams.get(stream) && this._saved.has(key))
                this._apply(stream, this._saved.get(key), false);
            this._streams.set(stream, key);
        }
        this.emit('changed');
    }

    get groups() {
        const groups = new Map();
        for (const [stream, key] of this._streams) {
            if (!key)
                continue;
            const state = stream.get_state();
            const active = state === Gvc.MixerStreamState.RUNNING || state === Gvc.MixerStreamState.INVALID;
            const group = groups.get(key);
            if (group) {
                group.active ||= active;
            } else {
                groups.set(key, {key, name: stream.get_name() || stream.get_application_id(),
                    icon: stream.get_icon_name() || 'audio-x-generic-symbolic', active});
            }
        }
        return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name));
    }

    level(key) {
        for (const [stream, streamId] of this._streams) {
            if (streamId === key)
                return stream.is_muted ? 0 : stream.volume / this._control.get_vol_max_norm();
        }
        return 0;
    }

    _apply(stream, level, unmute) {
        const volume = Math.round(level * this._control.get_vol_max_norm());
        if (stream.volume !== volume) {
            stream.volume = volume;
            stream.push_volume();
        }
        if (unmute && level > 0 && stream.is_muted)
            stream.change_is_muted(false);
    }

    setLevel(key, value) {
        const level = Math.max(0, Math.min(1, value));
        for (const [stream, streamId] of this._streams) {
            if (streamId === key)
                this._apply(stream, level, true);
        }
        this._saved.set(key, level);
        // Un movimiento continuo del deslizador sólo necesita una escritura al terminar.
        if (this._saveId)
            GLib.source_remove(this._saveId);
        this._saveId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 350, () => {
            this._saveId = 0;
            this._save();
            return GLib.SOURCE_REMOVE;
        });
    }

    _save() {
        global.set_persistent_state(APP_VOLUMES, new GLib.Variant('a{sd}', Object.fromEntries(this._saved)));
    }

    destroy() {
        if (this._refreshId)
            GLib.source_remove(this._refreshId);
        if (this._saveId) {
            GLib.source_remove(this._saveId);
            this._save();
        }
        this._control.disconnectObject(this);
        for (const stream of this._streams.keys())
            stream.disconnectObject(this);
        this._streams.clear();
    }
}
