package com.infinitumcorp.hrvst;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        // HRVST's own crash/ANR telemetry (HrvstExitPlugin), read by the web app on launch.
        registerPlugin(HrvstExitPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
