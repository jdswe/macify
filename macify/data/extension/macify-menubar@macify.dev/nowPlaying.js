// «Ahora suena»: el panel que se abre al pulsar la cápsula de música, como en el Centro de
// control de macOS. Carátula, título, progreso (se puede adelantar), anterior / pausa /
// siguiente y volumen del sistema. La posición sólo se consulta mientras está abierto.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as Slider from 'resource:///org/gnome/shell/ui/slider.js';

import {_} from './i18n.js';

const VERTICAL = Clutter.Orientation.VERTICAL;

function clock(microseconds) {
    const seconds = Math.max(0, Math.floor(microseconds / 1e6));
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = String(seconds % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

function label(style, text = '') {
    const widget = new St.Label({text, style_class: style, x_expand: true});
    widget.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    return widget;
}

function iconButton(icon, name, action) {
    const button = new St.Button({
        style_class: 'macify-np-button',
        child: new St.Icon({icon_name: icon, icon_size: 20}),
        accessible_name: name,
        can_focus: true,
    });
    button.connect('clicked', action);
    return button;
}

export class NowPlaying {
    constructor(menu, volume, appVolume, onSelect) {
        this._menu = menu;
        this._volume = volume;
        this._appVolume = appVolume;
        this._onSelect = onSelect;
        this._rows = new Map();
        this._sourceButtons = new Map();
        this._positionGeneration = 0;
        this._player = null;

        const item = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        item.add_style_class_name('macify-np');
        // Es información, no una opción: sin el gris de «no disponible» que le pone el tema.
        item.remove_style_class_name('popup-inactive-menu-item');
        item.remove_style_pseudo_class('insensitive');
        const box = new St.BoxLayout({orientation: VERTICAL, x_expand: true, style_class: 'macify-np-box'});

        // Con varias apps sonando (un curso y la música), se elige cuál controlar.
        this._sources = new St.BoxLayout({orientation: VERTICAL, style_class: 'macify-np-sources', x_expand: true});
        this._sourceScroll = this._scroll(this._sources, 'macify-np-source-list');

        const header = new St.BoxLayout({style_class: 'macify-np-header'});
        this._art = new St.Icon({style_class: 'macify-np-art', icon_size: 56, fallback_icon_name: 'audio-x-generic-symbolic'});
        const titles = new St.BoxLayout({orientation: VERTICAL, x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        this._title = label('macify-np-title');
        this._artist = label('macify-np-artist');
        this._app = label('macify-np-app');
        titles.add_child(this._title);
        titles.add_child(this._artist);
        titles.add_child(this._app);
        header.add_child(this._art);
        header.add_child(titles);

        this._progress = new Slider.Slider(0);
        this._progress.add_style_class_name('macify-slider');
        this._progress.add_style_class_name('macify-np-progress');
        this._progress.connect('drag-begin', () => {
            this._dragGeneration = this._positionGeneration;
        });
        this._progress.connect('drag-end', () => {
            if (this._player && this._dragGeneration === this._positionGeneration) {
                this._resetPositionRequest();
                this._player?.seek(this._progress.value);
                this._showTime(this._progress.value * this._player.length);
            }
            this._dragGeneration = null;
        });
        const times = new St.BoxLayout({style_class: 'macify-np-times'});
        this._elapsed = new St.Label({style_class: 'macify-np-time', x_expand: true});
        this._remaining = new St.Label({style_class: 'macify-np-time'});
        times.add_child(this._elapsed);
        times.add_child(this._remaining);

        const controls = new St.BoxLayout({style_class: 'macify-np-controls', x_align: Clutter.ActorAlign.CENTER});
        this._previous = iconButton('media-skip-backward-symbolic', _('Previous'), () => this._player?.previous());
        this._play = iconButton('media-playback-pause-symbolic', _('Play/Pause'), () => this._player?.playPause());
        this._next = iconButton('media-skip-forward-symbolic', _('Next'), () => this._player?.next());
        this._play.add_style_class_name('macify-np-play');
        [this._previous, this._play, this._next].forEach(b => controls.add_child(b));

        this._trackWidgets = [header, this._progress, times, controls];
        this._appRows = new St.BoxLayout({orientation: VERTICAL, x_expand: true});
        this._appScroll = this._scroll(this._appRows, 'macify-np-app-list');
        this._appVolume.connectObject('levels-changed', () => {
            if (menu.isOpen && !this._syncing)
                this._syncAppLevels();
        }, this);

        this._volumeRow = new St.BoxLayout({style_class: 'macify-np-volume'});
        this._volumeSlider = new Slider.Slider(0);
        this._volumeSlider.add_style_class_name('macify-slider');
        this._volumeSlider.accessible_name = _('System');
        this._volumeSlider.connect('notify::value', () => {
            if (!this._syncing)
                this._volume.level = this._volumeSlider.value;
        });
        this._volumeRow.add_child(new St.Icon({icon_name: 'audio-volume-low-symbolic', icon_size: 16}));
        this._volumeRow.add_child(this._volumeSlider);
        this._volumeRow.add_child(new St.Label({text: _('System'), style_class: 'macify-np-volume-label',
            y_align: Clutter.ActorAlign.CENTER}));

        [this._sourceScroll, ...this._trackWidgets, this._appScroll, this._volumeRow].forEach(w => box.add_child(w));
        item.add_child(box);
        menu.addMenuItem(item);
        this.item = item;

        menu.connectObject('open-state-changed', (_m, open) => (open ? this._startTicking() : this._stopTicking()), this);
    }

    _scroll(list, style) {
        const scroll = new St.ScrollView({style_class: style, x_expand: true,
            hscrollbar_policy: St.PolicyType.NEVER, vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true});
        scroll.set_child(list);
        return scroll;
    }

    show(player, players, groups) {
        const trackChanged = this._player !== player || this._trackId !== player?.trackId ||
            this._trackTitle !== player?.title;
        this._player = player;
        this._trackId = player?.trackId;
        this._trackTitle = player?.title;
        if (trackChanged) {
            this._resetPositionRequest();
            this._progress.value = 0;
            this._elapsed.text = this._remaining.text = '';
        }
        this._showSources(player, players);
        this._showAppVolumes(groups);
        this._trackWidgets.forEach(widget => (widget.visible = Boolean(player)));
        this._progress.visible = Boolean(player?.length);
        if (!player)
            return;
        if (player.art)
            this._art.gicon = player.art;
        else
            this._art.icon_name = 'audio-x-generic-symbolic';
        this._title.text = player.title || player.appName;
        this._artist.text = player.artist;
        this._artist.visible = Boolean(player.artist);
        this._app.text = player.appName;
        this._play.child.icon_name = player.status === 'Playing'
            ? 'media-playback-pause-symbolic' : 'media-playback-start-symbolic';
        this._previous.reactive = player.canPrevious;
        this._next.reactive = player.canNext;
        this._previous.opacity = player.canPrevious ? 255 : 90;
        this._next.opacity = player.canNext ? 255 : 90;
        this._progress.reactive = player.canSeek;
        if (trackChanged && this._menu.isOpen)
            this._tick();
    }

    _showAppVolumes(groups) {
        const keys = new Set(groups.map(group => group.key));
        for (const [key, {row}] of this._rows) {
            if (!keys.has(key)) {
                this._rows.delete(key);
                row.destroy();
            }
        }
        for (const {key, name, icon} of groups) {
            if (this._rows.has(key))
                continue;
            const row = new St.BoxLayout({style_class: 'macify-np-volume macify-np-app-volume'});
            const slider = new Slider.Slider(0);
            slider.add_style_class_name('macify-slider');
            slider.x_expand = true;
            slider.accessible_name = `${_('App volume')} · ${name}`;
            const appLabel = label('macify-np-volume-label', name);
            appLabel.x_expand = false;
            appLabel.y_align = Clutter.ActorAlign.CENTER;
            row.add_child(new St.Icon({icon_name: icon, icon_size: 16}));
            row.add_child(slider);
            row.add_child(appLabel);
            this._appRows.add_child(row);
            this._rows.set(key, {row, slider});
            slider.connect('notify::value', () => {
                if (!this._syncing)
                    this._appVolume.setLevel(key, slider.value);
            });
        }
        this._appScroll.visible = groups.length > 0;
        this._syncAppLevels();
    }

    _syncAppLevels() {
        this._syncing = true;
        for (const [key, {slider}] of this._rows) {
            if (!slider._grab)
                slider.value = Math.min(1, this._appVolume.level(key));
        }
        this._syncing = false;
    }

    _showSources(active, players) {
        this._sources.visible = this._sourceScroll.visible = players.length > 1;
        for (const [player, button] of this._sourceButtons) {
            if (!players.includes(player)) {
                this._sourceButtons.delete(player);
                button.destroy();
            }
        }
        for (const player of players) {
            let button = this._sourceButtons.get(player);
            if (!button) {
                button = new St.Button({style_class: 'macify-np-source', toggle_mode: true, can_focus: true});
                button.connect('clicked', () => this._onSelect(player));
                this._sources.add_child(button);
                this._sourceButtons.set(player, button);
            }
            const sameApp = players.some(other => other !== player && other.appName === player.appName);
            button.label = sameApp && player.title ? `${player.appName} · ${player.title}` : player.appName;
            button.checked = player === active;
        }
    }

    _syncVolume() {
        this._volumeRow.visible = this._volume.available;
        if (!this._volume.available || this._volumeSlider._grab)
            return;
        this._syncing = true;
        this._volumeSlider.maximum_value = this._volume.maxLevel;
        this._volumeSlider.clearMarks?.();
        if (this._volume.maxLevel > 1)
            this._volumeSlider.addMark?.(1);
        this._volumeSlider.value = this._volume.level;
        this._syncing = false;
    }

    _resetPositionRequest() {
        this._positionGeneration++;
        this._positionPending = false;
    }

    _showTime(position) {
        this._elapsed.text = clock(position);
        this._remaining.text = `−${clock(this._player.length - position)}`;
    }

    _tick() {
        const player = this._player;
        if (!player?.length || this._positionPending || this._progress._grab)
            return;
        const generation = this._positionGeneration;
        this._positionPending = true;
        player.fetchPosition(position => {
            if (generation !== this._positionGeneration)
                return;
            this._positionPending = false;
            if (position === null || this._progress._grab)
                return;
            position = Math.min(player.length, Math.max(0, position));
            this._progress.value = position / player.length;
            this._showTime(position);
        });
    }

    _startTicking() {
        this._unwatchVolume = this._volume.watch(() => this._syncVolume(), this);
        this._syncAppLevels();
        this._tick();
        this._tickId ??= GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
            this._tick();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopTicking() {
        this._resetPositionRequest();
        this._unwatchVolume?.();
        this._unwatchVolume = null;
        if (this._tickId)
            GLib.source_remove(this._tickId);
        this._tickId = null;
    }

    destroy() {
        this._stopTicking();
        this._menu.disconnectObject(this);
        this._appVolume.disconnectObject(this);
    }
}
