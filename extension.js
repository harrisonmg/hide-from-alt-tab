import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {Extension, InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as AltTab from 'resource:///org/gnome/shell/ui/altTab.js';
import {SwitcherPopup} from 'resource:///org/gnome/shell/ui/switcherPopup.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {WindowMenu} from 'resource:///org/gnome/shell/ui/windowMenu.js';
import {WindowPreview} from 'resource:///org/gnome/shell/ui/windowPreview.js';

// The flag lives on the window object itself so it survives the extension
// being disabled and re-enabled (which happens on every screen lock).
const FLAG = '_hideFromAltTab';
const BUTTON = '_hideFromAltTabButton';

const isHidden = window => window?.[FLAG] === true;

function setHidden(window, hidden) {
    if (hidden)
        window[FLAG] = true;
    else
        delete window[FLAG];
}

export default class HideFromAltTab extends Extension {
    enable() {
        this._injections = new InjectionManager();
        this._buttons = new Set();

        // Alt-Tab, Super-Tab and Alt-Esc all build their lists from this.
        this._injections.overrideMethod(Meta.Display.prototype, 'get_tab_list',
            original => function (type, workspace) {
                const windows = original.call(this, type, workspace);
                if (type === Meta.TabList.DOCKS)
                    return windows;
                return windows.filter(w => !isHidden(w));
            });

        // Activating an app (Super+number, clicking its dash icon) focuses its
        // most recent window. Skip hidden windows; if the app has no others,
        // open a new window rather than land on a hidden one.
        this._injections.overrideMethod(Shell.App.prototype, 'activate',
            original => function () {
                const windows = this.get_windows().filter(w => !w.skip_taskbar);
                if (!windows.some(isHidden))
                    return original.call(this);

                const target = windows.find(w => !isHidden(w));
                if (target)
                    Main.activateWindow(target);
                else
                    this.open_new_window(-1);
            });

        // Alt-` (switch between windows of one app) uses the app's own list.
        this._injections.overrideMethod(AltTab.GroupCyclerPopup.prototype, '_getWindows',
            original => function () {
                return original.call(this).filter(w => !isHidden(w));
            });

        // The switchers start on the second entry, assuming the first is the
        // focused window. When the focused window is hidden from the list,
        // the first entry is already the previous window.
        const focusIsHidden = () => isHidden(global.display.focus_window);

        this._injections.overrideMethod(SwitcherPopup.prototype, '_initialSelection',
            original => function (backward, binding) {
                if (!backward && focusIsHidden())
                    this._select(0);
                else
                    original.call(this, backward, binding);
            });

        this._injections.overrideMethod(AltTab.AppSwitcherPopup.prototype, '_initialSelection',
            original => function (backward, binding) {
                if (!backward && focusIsHidden() && binding === 'switch-applications')
                    this._select(0);
                else if (!backward && focusIsHidden() && binding === 'switch-group')
                    this._select(0, 0);
                else
                    original.call(this, backward, binding);
            });

        const extension = this;

        // The shell hides a preview's overlay shortly after the pointer
        // leaves it, unless the pointer is on one of its own buttons. Give
        // our button the same treatment, otherwise it hides under the
        // pointer, which re-enters the preview, and the overlay flickers.
        this._injections.overrideMethod(WindowPreview.prototype, 'hideOverlay',
            original => function (animate) {
                if (this[BUTTON]?.hover)
                    return;
                original.call(this, animate);
            });

        this._injections.overrideMethod(WindowPreview.prototype, '_init',
            original => function (...args) {
                original.call(this, ...args);
                extension._addButton(this);
            });

        this._injections.overrideMethod(WindowMenu.prototype, '_buildMenu',
            original => function (window) {
                original.call(this, window);
                this.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
                const item = this.addAction('Hide from Alt-Tab',
                    () => setHidden(window, !isHidden(window)));
                item.setOrnament(isHidden(window)
                    ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);
            });
    }

    disable() {
        this._injections.clear();
        this._injections = null;

        for (const button of this._buttons)
            button.destroy();
        this._buttons = null;
    }

    _addButton(preview) {
        const window = preview.metaWindow;
        const container = preview.window_container;
        const closeButton = preview._closeButton;
        // Top corner opposite the close button.
        const onRight = preview._closeButtonSide === St.Side.LEFT;

        const button = new St.Button({
            style_class: 'window-close hide-from-alt-tab-button',
            toggle_mode: true,
            checked: isHidden(window),
        });
        const sync = () => {
            button.icon_name = button.checked
                ? 'view-conceal-symbolic' : 'view-reveal-symbolic';
            // Red while hidden. Inline, because the shell's own
            // .window-close rule outranks an extension stylesheet.
            button.style = button.checked
                ? 'background-color: #c01c28; color: #ffffff;' : null;
        };
        sync();
        button.connect('notify::checked', () => {
            setHidden(window, button.checked);
            sync();
        });

        button.add_constraint(new Clutter.BindConstraint({
            source: container,
            coordinate: Clutter.BindCoordinate.POSITION,
        }));
        button.add_constraint(new Clutter.AlignConstraint({
            source: container,
            align_axis: Clutter.AlignAxis.X_AXIS,
            pivot_point: new Graphene.Point({x: 0.5, y: -1}),
            factor: onRight ? 1 : 0,
        }));
        button.add_constraint(new Clutter.AlignConstraint({
            source: container,
            align_axis: Clutter.AlignAxis.Y_AXIS,
            pivot_point: new Graphene.Point({x: -1, y: 0.5}),
            factor: 0,
        }));

        // Fade in and out with the window title, and follow the close
        // button's hover offsets, mirrored horizontally.
        const flags = GObject.BindingFlags.SYNC_CREATE;
        const bindings = [
            preview._title.bind_property('visible', button, 'visible', flags),
            preview._title.bind_property('opacity', button, 'opacity', flags),
            closeButton.bind_property('translation-y', button, 'translation-y', flags),
            closeButton.bind_property_full('translation-x', button, 'translation-x',
                flags, (_binding, value) => [true, -value], null),
        ];

        preview.add_child(button);
        preview[BUTTON] = button;

        // hideOverlay is skipped while the pointer is on the button, so
        // finish the job once the pointer has left both it and the preview.
        let leaveTimeoutId = 0;
        button.connect('notify::hover', () => {
            if (button.hover || leaveTimeoutId)
                return;
            leaveTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 200, () => {
                leaveTimeoutId = 0;
                const stillOver = [preview, button, closeButton, preview._icon, preview._title]
                    .some(a => a['has-pointer']);
                if (!stillOver)
                    preview.hideOverlay(true);
                return GLib.SOURCE_REMOVE;
            });
        });

        this._buttons.add(button);
        button.connect('destroy', () => {
            bindings.forEach(b => b.unbind());
            if (leaveTimeoutId)
                GLib.source_remove(leaveTimeoutId);
            delete preview[BUTTON];
            this._buttons?.delete(button);
        });
    }
}
