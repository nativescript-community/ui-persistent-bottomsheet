// Svelte 5 binding, for @nativescript-community/svelte-native >= 5. The Svelte 4 one is in ../svelte.
// The single entry of a Svelte 5 app: the element (`register()`) and the `bottomsheet` JSX typings.
// The `reference` brings in the `svelteNative.JSX` types declared below: an `import type {}` would be dropped by the declaration emit.
/// <reference types="@nativescript-community/svelte-native" preserve="true" />
import { NativeViewElementNode, registerElement } from '@nativescript-community/svelte-native/dom';
import type { Color, EventData, PropertyChangeData } from '@nativescript/core';
import { BottomSheetEventData, PersistentBottomSheet, PersistentBottomSheetProperties } from '../';

export default class PersistentBottomSheetElement extends NativeViewElementNode<PersistentBottomSheet> {
    constructor() {
        super('bottomsheet', PersistentBottomSheet);
    }

    static register() {
        registerElement('bottomsheet', () => new PersistentBottomSheetElement());
    }
}

// The attributes are the `PersistentBottomSheetProperties` of the plugin; only what a template writes differently is here.
declare global {
    namespace svelteNative.JSX {
        // the sheet view and the list are not attributes of the sheet: the view puts `prop:<name>` on itself and the sheet takes it
        interface ViewAttributes {
            'prop:bottomSheet'?: boolean | string;
            'prop:scrollView'?: boolean | string;
        }
        interface PersistentBottomSheetAttributes extends AbsoluteLayoutAttributes, Partial<Omit<PersistentBottomSheetProperties, 'backdropColor' | 'gestureEnabled'>> {
            // converted by the plugin, so a template can write `backdropColor="#000000"` or `gestureEnabled="false"`
            backdropColor?: Color | string;
            gestureEnabled?: boolean | string;
            'on:dragStart'?: (args: EventData) => void;
            'on:animate'?: (args: BottomSheetEventData) => void;
            'on:animated'?: (args: BottomSheetEventData) => void;
            'on:stepIndexChange'?: (args: PropertyChangeData) => void;
        }
        interface IntrinsicElements {
            bottomsheet: PersistentBottomSheetAttributes;
        }
    }
}
export type PersistentBottomSheetAttributes = svelteNative.JSX.PersistentBottomSheetAttributes;
