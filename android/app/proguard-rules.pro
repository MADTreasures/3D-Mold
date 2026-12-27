# The JS bridge is called by name from the page (window.AndroidBridge.*): its
# @JavascriptInterface methods must survive shrinking, renaming and optimisation.
-keepattributes RuntimeVisibleAnnotations,AnnotationDefault

-keep class ch.madtreasures.mold3d.AndroidBridge {
    @android.webkit.JavascriptInterface public <methods>;
}

-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
