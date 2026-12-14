# Personalidad del droide

En **Droide**, las voces y los bailes son controles separados. Las voces se pueden
probar sin conectarse. Las reproduce el teléfono; el BB-8 no recibe audio.
Desactivar **Sonido** corta una voz que ya esté sonando. Ninguna voz, conexión o
evento del mapa inicia un baile por su cuenta.

| Baile | Qué intenta hacer | Tiempo nominal |
|---|---|---:|
| Saludo | Un paso al frente, una pausa y un paso en sentido opuesto. | 2,0 s |
| Curiosidad | Dos pasos oblicuos, separados por pausas, y un tercer paso en dirección distinta. | 2,9 s |
| Festejo | Cuatro pulsos cortos en distintas direcciones. | 3,5 s |

Los rumbos se toman de la orientación al iniciar la rutina. Son pulsos de marcha
con pausas, no giros animados de la cabeza ni retorno al origen. El recorrido
real depende de la superficie, la inercia, la batería y la calidad del localizador.

## Iniciar y frenar

- Cada baile necesita su propia confirmación. Para probarlo en el robot, dejalo
  quieto en piso plano y despejá **1 m de radio** desde su centro. Hacé la
  prueba lejos de mascotas, escaleras, bordes, muebles y alfombras sueltas. En el
  robot real se exige alineación, mando y STOP probados, y autonomía habilitada
  para esa conexión. El permiso de baile no reemplaza esos controles.
- El controlador mantiene ocupaciones y zonas prohibidas del mapa, incluso
  en una pausa. Usa un segmento adelantado y un margen ligado a la incertidumbre.
  En piso sin clasificar, la persona que confirma verifica el lugar, no la app.
- Cada movimiento tiene su propio plazo, comandos hasta 0,27 (escala de la app
  de 0 a 1) y una pausa de al menos 390 ms entre pasos. Si se demora un ciclo no
  comprime ni saltea las pausas para recuperar tiempo. Cancela al perder el control
  o la posición, por contacto, batería baja, desplazamiento excesivo o falta de
  avance reportado. Nunca vuelve a intentar ni retrocede solo.
- **STOP**, perder el foco o salir del panel cancelan el baile. La app envía STOP
  por el transporte independientemente del audio; no puede retirar un paquete
  que el controlador Bluetooth ya transmitió. Estos límites no sustituyen
  verificar el frenado del robot y mantener el espacio despejado.

## Qué se verificó

Además de las pruebas de guardas, en el simulador se ensayaron 480 ejecuciones
reproducibles con ciclos de control variables de 50 a 150 ms. Terminaron las 414
que conservaron el control y las 66 con una pausa inyectada tras el primer pulso
no se reanudaron. En esas escenas de piso libre la distancia al origen no superó
13 cm. Esto no es una medida de frenado ni de alcance del BB-8 real.

## Qué verificar

1. Sin robot, abrí **Droide** y probá cada voz. No debe aparecer una orden de
   movimiento. Apagá el sonido mientras se reproduce una para verificar el corte.
2. En Demo, elegí una rutina. No debe empezar al seleccionarla ni al cancelar
   la confirmación. Confirmá una sola vez y mirá los cambios de rumbo en el mapa.
   No se mueve ningún BB-8 conectado. Probá STOP durante un pulso, salí de pantalla
   durante una pausa y comprobá que volver no reanude la rutina.
3. Solo después, probá en un BB-8 real con supervisión. Verificá primero que el
   joystick y STOP respondan; usá Saludo en lugar de Festejo como primera prueba.
   Si no se mueve, se desvía más allá de lo esperado o rebota, no subas la
   potencia. Frená y revisá el piso, la carga, la cabeza y la orientación.

## Procedencia de las voces

Se generaron de cero con un sintetizador reproducible de modulación de frecuencia
y contornos de tono, con un ruido y un eco cortos. No se usaron audios, efectos,
música ni voces extraídos de películas, juegos, librerías o la app original.
Son tres WAV mono de 24 kHz de menos de 0,7 s cada uno. Las señales originales
de iniciar ruta, llegada y STOP no se cambiaron.

```sh
python3 tools/make_droid_voices.py             # rehacer las tres voces
python3 tools/make_droid_voices.py --check     # verificar los archivos incluidos
./gradlew :core:test --tests 'app.bb8.rewrite.personality.*'
```
