"""Render on CPU. Run blender -b -t 1 --factory-startup --python-exit-code 1 -P scene.py."""
from math import radians
from pathlib import Path
import bpy
from mathutils import Vector

bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.engine = "CYCLES"
scene.cycles.device = "CPU"
scene.cycles.samples = 6
scene.cycles.max_bounces = 3
scene.cycles.use_denoising = False
scene.render.resolution_x, scene.render.resolution_y = 256, 144
scene.render.resolution_percentage = 100
scene.render.image_settings.file_format = "PNG"
scene.render.image_settings.color_mode = "RGB"
scene.render.filepath = str(Path("orbit.png").absolute())
scene.world = bpy.data.worlds.new("Night")
scene.world.color = (0.055, 0.064, 0.14)


def material(name, color, metal=0):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    surface = m.node_tree.nodes.get("Principled BSDF")
    surface.inputs["Base Color"].default_value = (*color, 1)
    surface.inputs["Metallic"].default_value = metal
    surface.inputs["Roughness"].default_value = .32
    bpy.context.object.data.materials.append(m)


bpy.ops.mesh.primitive_plane_add(size=80)
material("Backdrop", (.026, .044, .095))
bpy.ops.mesh.primitive_ico_sphere_add(subdivisions=2, radius=.92, location=(0, 0, 1.35))
material("Ocean", (.04, .34, .66), .42)
bpy.ops.mesh.primitive_torus_add(major_radius=1.45, minor_radius=.065,
    rotation=(radians(29), radians(-17), 0), location=(0, 0, 1.35))
material("Aurora", (1.0, .46, .13), .21)
bpy.ops.mesh.primitive_ico_sphere_add(radius=.26, location=(1.52, .4, 2.1))
material("Moon", (.8, .78, .64), .14)
for position, energy, color in [((-3, -4, 5), 630, (1., .84, .62)),
                                ((2, 1, 4), 560, (.25, .68, 1.))]:
    bpy.ops.object.light_add(type="AREA", location=position)
    light = bpy.context.object
    light.data.energy, light.data.size, light.data.color = energy, 3, color
    light.rotation_euler = (Vector((0, 0, 1.35)) - light.location).to_track_quat("-Z", "Y").to_euler()
bpy.ops.object.camera_add(location=(3.2, -7, 4.3))
scene.camera = bpy.context.object
scene.camera.rotation_euler = (Vector((0, 0, 1.35)) - scene.camera.location).to_track_quat("-Z", "Y").to_euler()
bpy.ops.render.render(write_still=True)
print("NINOID_RENDER_OK", Path("orbit.png").stat().st_size)
