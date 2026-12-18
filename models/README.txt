YOUR 3D CAR MODELS (already added)
==================================
  car1.glb     Nissan GT-R
  car2.glb     Mazda RX-7
  car3.glb     Camaro ZL1      (file points sideways, fixed with MODEL_TWEAKS[3])
  car4.glb     Dodge Challenger
  car5.glb     Lamborghini
  police.glb   police cars that chase you

To replace a model, overwrite the file (keep the name, .glb format).
Model faces backwards or sideways?  In race.js find MODEL_TWEAKS and add e.g.  5: { rotY: Math.PI }
Model too big / small?              MODEL_TWEAKS:  5: { length: 5.2 }
Missing file = that car falls back to a simple box car.
