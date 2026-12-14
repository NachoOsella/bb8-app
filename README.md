# BB-8 Survey

Una app Android para manejar el Sphero BB-8, registrar por dónde pasó y
planificar rutas por piso que ya recorrió. Funciona sin cuenta ni cámara.
El modo demo usa un simulador: no busca ni mueve un robot.

[Primeros pasos](rewrite-android/README.md) ·
[Capturas](rewrite-android/docs/screens/README.md) ·
[Cómo probar en el piso](rewrite-android/docs/manual-validation.md)

## Compilar y probar

Abrí `rewrite-android/` en Android Studio o usá JDK 17 (también funciona con
21) y Android SDK 35 con build-tools 35.0.0:

```sh
cd rewrite-android
./gradlew :core:test :app:testDebugUnitTest :app:assembleDebug
```

El APK de prueba queda en
`rewrite-android/app/build/outputs/apk/debug/app-debug.apk`.
En GitHub también podés generarlo desde [Actions → Android APK](https://github.com/NachoOsella/bb8-app/actions/workflows/android-apk.yml).
Usá **Run workflow** en la rama con BB-8 Survey y descargá `bb8-survey-debug`
de **Artifacts**. Es un APK de prueba, no una publicación en Releases.

En Android se identifica como `app.bb8.rewrite`. No importa mapas de la app
anterior ni la reemplaza en el teléfono. Antes de habilitar rutas con el robot,
probá el mando y STOP en un piso despejado. Las pruebas de software no
confirman qué pasa en el piso real ni si el robot frena si se corta Bluetooth.

## Protocolo y proyecto anterior

Esta es la única app que se mantiene acá. La versión React Native/Expo, las
herramientas de simulación y entrenamiento y sus pesos siguen en el
[último commit de la app anterior](https://github.com/NachoOsella/bb8-app/tree/854f4a2a3c1092cb25ec5112fcf929b36154f67c).
No hace falta instalarlos para compilar BB-8 Survey.

[Archivo de investigación](docs/README.md) ·
[Arquitectura de BB-8 Survey](rewrite-android/docs/architecture.md)

Proyecto no oficial. No incluye grabaciones ni otros recursos de Star Wars.
