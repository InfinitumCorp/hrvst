package com.infinitumcorp.hrvst;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

public class HrvstExitPluginTest {
    @Test
    public void installSourceMapsToTheCatalogValues() {
        assertEquals("store", HrvstExitPlugin.installSourceOf("com.android.vending"));
        assertEquals("store", HrvstExitPlugin.installSourceOf("ru.vk.store"));
        assertEquals("sideload", HrvstExitPlugin.installSourceOf(null));
        assertEquals("sideload", HrvstExitPlugin.installSourceOf(""));
        assertEquals("sideload", HrvstExitPlugin.installSourceOf("com.android.shell"));
        assertEquals("sideload", HrvstExitPlugin.installSourceOf("com.google.android.packageinstaller"));
        assertEquals("unknown", HrvstExitPlugin.installSourceOf("org.example.someinstaller"));
    }
}
