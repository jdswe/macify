// Dos tarjetas en la columna desplazable del calendario. El reloj sólo se redibuja
// mientras el menú está abierto; cerrado, basta un aviso al terminar la sesión.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {_} from './i18n.js';

const FOCUS_SECONDS = 25 * 60;
const TIMER_KEY = 'macify-focus-session';
const TASKS_KEY = 'macify-tasks';

function card(title, icon) {
    const box = new St.BoxLayout({vertical: true, x_expand: true, style_class: 'macify-widget'});
    const heading = new St.BoxLayout({style_class: 'macify-widget-heading'});
    heading.add_child(new St.Icon({icon_name: icon, icon_size: 16}));
    heading.add_child(new St.Label({text: title, y_align: Clutter.ActorAlign.CENTER}));
    box.add_child(heading);
    return box;
}

function iconButton(icon, name) {
    return new St.Button({
        can_focus: true, accessible_name: name, style_class: 'macify-widget-action',
        child: new St.Icon({icon_name: icon, icon_size: 16}),
    });
}

class FocusTimer {
    constructor(menu) {
        this._menu = menu;
        // El estado de sesión sobrevive al bloqueo y a la recarga de la extensión.
        [this._deadline, this._remaining] = global.get_runtime_state(TIMER_KEY, new GLib.VariantType('(xi)'))?.deepUnpack()
            ?? [0, FOCUS_SECONDS];
        this.actor = card(_('Focus timer'), 'alarm-symbolic');
        const line = new St.BoxLayout({style_class: 'macify-widget-line'});
        this._clock = new St.Label({x_expand: true, y_align: Clutter.ActorAlign.CENTER,
            style_class: 'macify-widget-clock'});
        this._toggle = new St.Button({can_focus: true, style_class: 'macify-widget-action'});
        this._toggle.connect('clicked', () => this._toggleTimer());
        this._reset = iconButton('view-refresh-symbolic', _('Reset timer'));
        this._reset.connect('clicked', () => this._setTimer(0, FOCUS_SECONDS));
        for (const actor of [this._clock, this._toggle, this._reset])
            line.add_child(actor);
        this.actor.add_child(line);
        this._menuSignal = menu.connect('open-state-changed', () => this._sync());
        this._sync();
    }

    _secondsLeft() {
        return this._deadline ? Math.max(0, Math.ceil((this._deadline - GLib.get_monotonic_time()) / 1e6))
            : this._remaining;
    }

    _toggleTimer() {
        const seconds = this._secondsLeft();
        if (this._deadline)
            this._setTimer(0, seconds || FOCUS_SECONDS);
        else
            this._setTimer(GLib.get_monotonic_time() + seconds * 1e6, seconds);
    }

    _setTimer(deadline, remaining) {
        this._deadline = deadline;
        this._remaining = remaining;
        global.set_runtime_state(TIMER_KEY, new GLib.Variant('(xi)', [deadline, remaining]));
        this._sync();
    }

    _sync() {
        if (this._source)
            GLib.source_remove(this._source);
        this._source = 0;
        const seconds = this._secondsLeft();
        if (this._deadline && !seconds) {
            this._setTimer(0, FOCUS_SECONDS);
            Main.notify(_('Focus session complete'), _('Time for a break.'));
            return;
        }
        this._clock.text = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
        this._toggle.label = this._deadline ? _('Pause') : seconds === FOCUS_SECONDS ? _('Start') : _('Resume');
        this._reset.visible = Boolean(this._deadline) || seconds !== FOCUS_SECONDS;
        if (this._deadline) {
            const ms = Math.ceil((this._deadline - GLib.get_monotonic_time()) / 1000);
            const wait = this._menu.isOpen ? (ms - 1) % 1000 + 1 : ms;
            this._source = GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.max(1, wait), () => {
                this._source = 0;
                this._sync();
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    destroy() {
        this._menu.disconnect(this._menuSignal);
        if (this._source)
            GLib.source_remove(this._source);
        this.actor.destroy();
    }
}

class TaskList {
    constructor() {
        this.actor = card(_('Tasks'), 'view-list-symbolic');
        this._rows = new St.BoxLayout({vertical: true});
        this.actor.add_child(this._rows);
        const line = new St.BoxLayout({style_class: 'macify-widget-line'});
        this._entry = new St.Entry({hint_text: _('Add a task…'), accessible_name: _('Add a task…'),
            x_expand: true, can_focus: true});
        this._entry.clutter_text.set_max_length(180);
        this._entry.clutter_text.connect('activate', () => this._add());
        const add = iconButton('list-add-symbolic', _('Add task'));
        add.connect('clicked', () => this._add());
        line.add_child(this._entry);
        line.add_child(add);
        this.actor.add_child(line);
        this._tasks = global.get_persistent_state(TASKS_KEY, new GLib.VariantType('as'))?.deepUnpack() ?? [];
        for (const task of this._tasks)
            this._appendRow(task);
    }

    _add() {
        const text = this._entry.get_text().trim();
        if (!text)
            return;
        this._tasks.push(text);
        this._save();
        this._appendRow(text);
        this._entry.set_text('');
        this._entry.grab_key_focus();
    }

    _save() {
        global.set_persistent_state(TASKS_KEY, new GLib.Variant('as', this._tasks));
    }

    _appendRow(text) {
        const line = new St.BoxLayout({style_class: 'macify-widget-line'});
        line.add_child(new St.Icon({icon_name: 'checkbox-symbolic', icon_size: 16}));
        const label = new St.Label({text, x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        label.clutter_text.line_wrap = true;
        label.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        line.add_child(label);
        const row = new St.Button({can_focus: true, x_expand: true,
            accessible_name: _('Complete {task}', {task: text}), style_class: 'macify-widget-task', child: line});
        row.connect('clicked', () => {
            const index = this._rows.get_children().indexOf(row);
            this._tasks.splice(index, 1);
            this._save();
            row.destroy();
            const next = this._rows.get_children()[Math.min(index, this._tasks.length - 1)];
            (next ?? this._entry).grab_key_focus();
        });
        this._rows.add_child(row);
    }
}

export class ProductivityWidgets {
    constructor() {
        const date = Main.panel.statusArea.dateMenu;
        // El propio GNOME mantiene esta columna dentro del tamaño de la pantalla.
        const column = date._eventsItem.get_parent();
        this._timer = new FocusTimer(date.menu);
        this._list = new TaskList();
        const index = column.get_children().indexOf(date._eventsItem) + 1;
        column.insert_child_at_index(this._timer.actor, index);
        column.insert_child_at_index(this._list.actor, index + 1);
    }

    destroy() {
        this._timer.destroy();
        this._list.actor.destroy();
    }
}
