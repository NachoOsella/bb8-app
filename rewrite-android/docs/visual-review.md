# Revisión visual y de uso

La prioridad fue poder mirar al robot sin perder de vista el freno. Revisé la
app como un mando Android nativo, no como una página de presentación. Apliqué
la guía de diseño `design-taste-frontend` a la jerarquía, la legibilidad, el
contraste y los estados vacíos. Conservé el dibujo original del droide y los
dos soles, los botones de esquinas recortadas y el mismo orden de navegación.

[Ver las pantallas](screens/README.md)

## Qué cambió en cada vista

- **Conexión.** En pantallas altas se ve más cielo. En las bajas se recorta
  arriba para conservar los dos soles y el BB-8. El botón naranja busca por
  Bluetooth; el simulador se abre sin pedir permiso para usar el robot.
- **Mapa.** Cada modo tiene una marca visible además del color. Los puntos
  rojos son contactos, la línea amarilla es una hipótesis y la franja verde
  marca piso recorrido. Un mapa guardado no ubica al robot hasta realinear.
  Con las acciones de accesibilidad se puede mover el centro de la vista,
  cambiar la escala y elegir un punto sin arrastrar ni iniciar el recorrido.
- **Ruta y exploración.** La vista previa muestra el trayecto medido o el
  tramo de prueba. Si no hay paso, una cruz reemplaza la mira y se bloquea
  **Iniciar**. El espacio para instrucciones no cambia al elegir un destino.
- **Zonas y paradas.** En la primera prueba, un toque en Zonas podía seguir
  previsualizando un destino. Corregí cómo se conserva la herramienta activa.
  Al repetir, el primer toque agregó una exclusión, Quitar la borró y Parada
  agregó un punto intermedio al trayecto. Ningún toque inició el robot.
- **Manejar.** El centro del mando queda fijo al cambiar el texto. La flecha
  indica adelante. Cada cambio de dirección se envía al controlador en el
  evento de toque, sin esperar al próximo refresco. Al soltar se cancela el
  gesto. El mando recuerda que en manual no se evitan obstáculos.
- **Sistemas.** La guía usa los símbolos reales del mapa. Guardar, cargar y
  reiniciar piden confirmación en la misma pantalla. STOP queda fuera de la
  zona de desplazamiento, incluso al confirmar un cambio.

## Cómo se comprobó

En una copia de pruebas se abrió la **MainActivity** de la app mediante
Robolectric, Android 35 y gráficos nativos. Las capturas de 412 × 854 dp usan
la práctica de la app, no un mapa dibujado para la imagen. Se tocaron los
controles Compose para revisar el inicio, la ruta de 183 cm, STOP, las zonas,
el mando, Sistemas, la confirmación de guardado, el rechazo de una ruta, un
tramo exploratorio y una parada intermedia.

También se recorrieron conexión, mapa, zonas, mando y Sistemas a 320 × 568 dp
y a 360 × 640 dp con fuente al 180 %. En el segundo caso la primera pasada
cortaba la etiqueta Manejar y parte de las instrucciones. Se redistribuyó el
ancho de las pestañas y se dejó medir las líneas a Android. En la siguiente
pasada ambos textos se leyeron completos y STOP siguió visible.

Para probar dos dedos se inyectaron eventos táctiles de Android en la
actividad del simulador. Con el joystick arrastrado, un segundo dedo pulsó
STOP. Aunque el primero siguió moviéndose, el mando quedó centrado. Se
revisaron por separado vistas con datos de prueba para permisos, Bluetooth,
origen, precauciones, batería baja y mapa sin alinear. Esas vistas usaron
acciones inertes, sin intentar conectar un robot.

Las pruebas de `InteractionTest` cubren, entre otras cosas, la escala, las
coordenadas, los textos del lector, el contraste y la cancelación del gesto.
El color de texto se comprueba contra su fondo con una relación mínima de
4,5:1. Las teclas tienen un objetivo táctil mínimo de 48 dp.

Falta probar la app en el POCO con TalkBack y el BB-8 físico. Las capturas
no miden latencia de radio, tracción ni distancia de frenado. Para eso está
la [prueba de piso](manual-validation.md).
